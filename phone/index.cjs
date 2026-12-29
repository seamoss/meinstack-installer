// The phone page: a small function in the owner's AWS account that can see, start and stop one machine.
// Its address is public, so everything except the sign-in page needs a session, which only the password gives.
// The password is made by the installer (80 random bits), so a plain hash is enough and guessing is hopeless.
// What the machine is doing comes from a report it leaves in Parameter Store. Agents can influence that,
// so it is only ever shown as text.
"use strict";
const { createHash, createHmac, timingSafeEqual } = require("node:crypto");
const { gunzipSync } = require("node:zlib");

const DAYS = 30, FRESH = 180;
const now = () => Math.floor(Date.now() / 1000);
const stamp = (s) => new Date(s * 1000).toISOString().slice(0, 19) + "Z";
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const hash = (password) => createHash("sha256").update(String(password).toLowerCase().replace(/[^a-z0-9]/g, "")).digest("hex");

/** The few things this may ask AWS. */
function real(env) {
  const E = require("@aws-sdk/client-ec2"), S = require("@aws-sdk/client-ssm");
  const ec2 = new E.EC2Client({}), ssm = new S.SSMClient({}), InstanceIds = [env.INSTANCE];
  return {
    async machine() {
      const i = (await ec2.send(new E.DescribeInstancesCommand({ InstanceIds }))).Reservations[0].Instances[0];
      return { state: i.State.Name, type: i.InstanceType, launched: Math.floor(i.LaunchTime.getTime() / 1000), tags: Object.fromEntries(i.Tags.map((t) => [t.Key, t.Value])) };
    },
    report: async () => (await ssm.send(new S.GetParameterCommand({ Name: env.REPORT }))).Parameter.Value,
    start: () => ec2.send(new E.StartInstancesCommand({ InstanceIds })),
    stop: () => ec2.send(new E.StopInstancesCommand({ InstanceIds })),
    tag: (Key, Value) => ec2.send(new E.CreateTagsCommand({ Resources: InstanceIds, Tags: [{ Key, Value }] })),
  };
}

function make(env, aws, files) {
  const sign = (until) => createHmac("sha256", env.PASSWORD_HASH).update("session:" + until).digest("base64url"); // a new password signs everyone out
  const cookie = (value, seconds) => `__Host-s=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;
  const signedIn = (cookies) => {
    const [until, sig] = ((cookies || []).find((c) => c.startsWith("__Host-s=")) || "").slice(9).split(".");
    return !!sig && /^\d+$/.test(until) && same(sig, sign(until)) && Number(until) > now();
  };
  const reply = (statusCode, body, type, extra = {}, cookies) => ({
    statusCode, body, ...(cookies && { cookies }), ...(type === "font/woff2" && { isBase64Encoded: true }),
    headers: {
      "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-robots-tag": "noindex",
      "strict-transport-security": "max-age=31536000",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src 'self'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'", ...extra,
    },
  });
  const json = (code, data, cookies) => reply(code, JSON.stringify(data), "application/json", {}, cookies);

  /** What it is doing, or null if it has not said so since it started and within three minutes. */
  async function doing(m) {
    if (m.state !== "running") return null;
    try {
      const r = JSON.parse(await aws.report()), at = Date.parse(r.checked_at) / 1000;
      if (!(at > m.launched && Math.abs(now() - at) < FRESH)) return null;
      return {
        busy: Object.entries(r.holding).map(([what, [state, detail]]) => ({ what, known: state === "busy", detail: String(detail).slice(0, 200) })),
        off_in: r.mode === "live" ? Math.max(0, r.idle_limit_seconds - r.idle_seconds - (now() - at)) : null,
      };
    } catch (e) { console.log(JSON.stringify({ event: "no report", error: e.name })); return null; }
  }
  const later = (text) => { const t = Date.parse(text || "") / 1000; return t > now() ? t : null; };
  async function status() {
    const m = await aws.machine(), asked = Date.parse(m.tags.StopRequested || "") / 1000;
    return {
      name: m.tags.Name || "Workstation", host: env.HOST, state: m.state, type: m.type, on_for: m.state === "running" ? Math.max(0, now() - m.launched) : null,
      idle_stop: m.tags.IdleStop || null, keep_until: later(m.tags.KeepWarmUntil), stopping_when_idle: m.state === "running" && asked > m.launched && now() - asked < 3600, doing: await doing(m),
    };
  }
  const refuse = (error, more) => { throw Object.assign(new Error(error), { refused: { error, ...more } }); };
  const act = {
    async start() {
      const { state } = await aws.machine();
      if (state === "stopping") refuse("It's still turning off. Try again in a minute.");
      if (state !== "stopped" && state !== "running" && state !== "pending") refuse(`It can't start: it is ${state}.`);
      if (state === "stopped") await aws.start();
    },
    async stop(b) {
      const m = await aws.machine();
      if (m.state !== "running") refuse("It isn't on.");
      if (b.force !== true) refuse("Check first.", { confirm: true, doing: await doing(m) }); // always ask: something may have just started
      await aws.stop();
    },
    async "stop-when-idle"() {
      if ((await aws.machine()).state !== "running") refuse("It isn't on.");
      await aws.tag("StopRequested", stamp(now()));
    },
    async keep(b) {
      if (![0, 1, 2, 4].includes(b.hours)) refuse("Choose 1, 2 or 4 hours.");
      await aws.tag("KeepWarmUntil", stamp(now() + b.hours * 3600));
    },
  };

  return async (event) => {
    const { method } = event.requestContext.http, path = event.rawPath, headers = event.headers || {};
    try {
      if (method === "GET" && path === "/") return reply(200, files.page, "text/html; charset=utf-8");
      if (method === "GET" && path === "/font.woff2") return reply(200, files.font, "font/woff2", { "cache-control": "public, max-age=31536000, immutable" });
      if (!path.startsWith("/api/")) return reply(404, "Not found", "text/plain");
      const name = path.slice(5);
      let body = {};
      if (method === "POST") { // only our own page may press the buttons
        if (headers.origin !== "https://" + event.requestContext.domainName || headers["content-type"] !== "application/json") return json(403, { error: "Reload the page and try again." });
        const raw = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString() : event.body || "{}";
        if (raw.length > 2000) return json(413, { error: "Too much." });
        try { body = JSON.parse(raw); } catch { body = null; }
        if (!body || typeof body !== "object") return json(400, { error: "Reload the page and try again." });
        if (name === "sign-in") {
          const ok = typeof body.password === "string" && same(hash(body.password), env.PASSWORD_HASH);
          console.log(JSON.stringify({ event: "sign-in", ok }));
          const until = now() + DAYS * 86400;
          return ok ? json(200, {}, [cookie(`${until}.${sign(until)}`, DAYS * 86400)]) : json(401, { error: "That password isn't right." });
        }
      }
      if (!signedIn(event.cookies)) return json(401, { error: "Sign in again." });
      if (method === "GET" && name === "status") return json(200, await status());
      if (method === "POST" && name === "sign-out") return json(200, {}, [cookie("", 0)]);
      if (method !== "POST" || !Object.hasOwn(act, name)) return json(404, { error: "Not found." });
      await act[name](body);
      console.log(JSON.stringify({ event: "action", name }));
      return json(200, {});
    } catch (e) {
      if (e.refused) return json(409, e.refused);
      console.log(JSON.stringify({ event: "failed", path, error: `${e.name}: ${e.message}` }));
      return json(502, { error: /InsufficientInstanceCapacity/.test(e.name) ? "AWS has none of this size free right now. Try again in a few minutes." : "AWS refused or didn't answer. Try again." });
    }
  };
}

let handler;
exports.handler = (event) => (handler ||= make(process.env, real(process.env), { page: gunzipSync(Buffer.from(PAGE, "base64")).toString(), font: FONT }))(event);
Object.assign(exports, { make, hash, real });
const PAGE = "@@PAGE@@", FONT = "@@FONT@@"; // src/phone.js puts the files in here
