// The setup page's server. It listens on this computer only, and only the page it opened can use it.
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Cloud, explain, profiles, saveProfile } from "./aws.js";
import { Tailscale } from "./tailscale.js";
import { install, pair, STEPS } from "./install.js";
import * as config from "./config.js";
import { ASKS } from "./ask.js";
import { progress as done } from "./progress.js";
import { localTailscale, reaches } from "./local.js";

const UI = new URL("../ui/", import.meta.url);
const TYPES = { html: "text/html; charset=utf-8", woff2: "font/woff2" };
const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src 'self'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
class Refused extends Error {}
const need = (ok, why) => { if (!ok) throw new Refused(why); };
const clean = (v) => (typeof v === "string" ? v.trim() : "");
const KEY = /^[\x21-\x7e]{8,3000}$/;

const real = { cloud: (login, region) => new Cloud(login, region), tailscale: (t) => new Tailscale(t), install, pair, profiles, saveProfile, config, localTailscale, reaches };

export function setupServer(deps = real) {
  const secret = randomBytes(24).toString("base64url");
  const s = { login: null, region: null, account: null, tailscale: null, sizes: null, job: null, signedIn: new Set() };

  const api = {
    async state() {
      const saved = await deps.config.load();
      return { profiles: await deps.profiles(), saved: saved && { name: saved.name, region: saved.region, host: saved.host || null },
        account: s.account, region: s.region, tailscale: !!s.tailscale, job: s.job && api.progress() };
    },
    async aws(b) {
      need(!s.job?.running, "Setup is already running.");
      let login;
      if (b.profile != null) {
        need((await deps.profiles()).includes(b.profile), "Choose one of the logins in the list.");
        login = { profile: b.profile };
      } else {
        const keys = { accessKeyId: clean(b.accessKeyId), secretAccessKey: clean(b.secretAccessKey), ...(clean(b.sessionToken) && { sessionToken: clean(b.sessionToken) }) };
        need(/^A[A-Z0-9]{15,127}$/.test(keys.accessKeyId), "The access key ID should start with AKIA or ASIA.");
        need(/^[A-Za-z0-9/+=]{30,}$/.test(keys.secretAccessKey), "The secret access key looks incomplete.");
        login = { keys };
      }
      const region = clean(b.region) || "us-west-2";
      need(/^[a-z]{2}(-[a-z]+)+-\d$/.test(region), "Choose a region.");
      const cloud = deps.cloud(login, region);
      const [account] = await Promise.all([cloud.identity(), cloud.mayCreate()]);
      if (login.keys && b.save) { await deps.saveProfile("meinstack", login.keys); login = { profile: "meinstack" }; }
      Object.assign(s, { login, region, account, sizes: await cloud.sizes() });
      return { account, region, sizes: s.sizes.map(({ zones, ...size }) => size) };
    },
    /** Is this computer on Tailscale, and can it open T3 yet? */
    async local() {
      const [me, box] = await Promise.all([deps.localTailscale(), deps.config.load()]);
      return { ...me, reaches: !!(s.job?.result && box?.host) && await deps.reaches(box.host) };
    },
    /** Optional: with a token, nobody has to press anything in Tailscale. */
    async tailscale(b) {
      const token = clean(b.token);
      if (!token) { s.tailscale = null; return { needs: [] }; }
      need(!token.startsWith("tskey-auth-"), "That is a join key. Make an API access token instead, which starts with tskey-api-.");
      need(/^tskey-api-[\w-]{10,}$/.test(token), "The token should start with tskey-api-.");
      const ts = deps.tailscale(token);
      const found = await ts.check();
      s.tailscale = ts;
      return found;
    },
    async launch(b) {
      need(!s.job?.running, "Setup is already running.");
      need(s.login && s.sizes, "Connect AWS first.");
      const size = s.sizes.find((x) => x.type === b.size);
      const saved = await deps.config.load();
      need(!saved || saved.region === s.region, `This computer already set up a workstation in ${saved?.region}. Choose that region to carry on, or run \`meinstack uninstall\` first.`);
      need(size && (saved?.instance || !size.problem), size?.problem || "Choose a size.");
      const disk = Number(b.disk), email = clean(b.email);
      need(Number.isInteger(disk) && disk >= 30 && disk <= 1000, "The disk can be 30 to 1000 GB.");
      need(b.idle === "off" || (/^\d+$/.test(b.idle) && b.idle >= 15 && b.idle <= 240), "Choose when it should turn itself off.");
      need(!email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "That email address looks wrong.");
      const keys = {}, plans = [];
      for (const k of ["claude", "codex", "mistral", "openrouter", "github"]) {
        if (b.plans?.includes(k)) { need(ASKS[k], "That has no plan to sign in with."); plans.push(k); continue; }
        const v = clean(b.keys?.[k]);
        if (v) { need(KEY.test(v), `The ${k} key has spaces or characters a key can't have.`); keys[k] = v; }
      }
      const job = s.job = { running: true, cards: [], actions: [], steps: STEPS.map(([id, title]) => ({ id, title, state: "wait" })), error: null, result: null };
      const cloud = deps.cloud(s.login, s.region);
      deps.install({
        cloud, tailscale: s.tailscale, cards: job.cards, actions: job.actions,
        choices: { name: "meinstack", region: s.region, login: s.login, size: size.type, zone: size.zones[0], disk, idle: String(b.idle), email, keys, plans, bedrock: b.bedrock === true, phone: b.phone === true, signedIn: s.signedIn },
        on(id, state, detail) { const step = job.steps.find((x) => x.id === id); Object.assign(step, { state, detail, started: step.started || Date.now() }); },
      }).then((r) => { job.result = r; }, (e) => {
        job.error = explain(e);
        const at = job.steps.find((x) => x.id === e.step);
        if (at) at.state = "fail";
      }).finally(() => { job.running = false; });
      return api.progress();
    },
    progress() {
      need(s.job, "Nothing is running.");
      return { running: s.job.running, steps: s.job.steps, done: done(s.job.steps), cards: s.job.cards.filter((c) => c.state !== "done" && c.state !== "skipped"), error: s.job.error, result: s.job.result };
    },
    async answer(b) {
      const card = s.job?.running && s.job.cards.findLast((c) => c.id === b.id);
      need(card && ["retry", "skip", "paste"].includes(b.do), "That sign-in is over.");
      const code = clean(b.code);
      need(b.do !== "paste" || KEY.test(code), "Paste the whole code.");
      need(b.do !== "skip" || card.skip, "This one is needed.");
      s.job.actions.push({ id: b.id, do: b.do, code });
      return {};
    },
    async pair() {
      const box = await deps.config.load();
      need(box?.host && s.login, "Finish the setup first.");
      const link = await deps.pair(deps.cloud(s.login, s.region), box);
      if (s.job?.result) Object.assign(s.job.result, link);
      return link;
    },
  };

  const server = createServer(async (req, res) => {
    const send = (code, type, body) => res.writeHead(code, {
      "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": CSP,
    }).end(body);
    const json = (code, data) => send(code, "application/json", JSON.stringify(data));
    try {
      const at = `127.0.0.1:${server.address().port}`;
      if (req.headers.host !== at) return send(403, "text/plain", "Not here."); // another site pointing its name at this computer
      const path = req.url.split("?")[0];
      if (req.method === "GET") {
        const name = path === "/" ? "index.html" : /^\/fonts\/([\w-]+\.woff2)$/.test(path) ? path.slice(1) : null;
        return name ? send(200, TYPES[name.split(".").pop()], await readFile(new URL(name, UI))) : send(404, "text/plain", "Not found.");
      }
      const got = Buffer.from(String(req.headers["x-setup"] || "")), want = Buffer.from(secret);
      if (req.method !== "POST" || got.length !== want.length || !timingSafeEqual(got, want)) return json(403, { error: "Open the setup page from the terminal again." });
      const call = path.startsWith("/api/") && Object.hasOwn(api, path.slice(5)) && api[path.slice(5)];
      if (!call) return json(404, { error: "Not found." });
      let text = "";
      for await (const part of req) if ((text += part).length > 20_000) return json(413, { error: "Too much." });
      json(200, await call(JSON.parse(text || "{}")));
    } catch (e) {
      json(400, { error: e instanceof Refused ? e.message : explain(e) });
    }
  });
  return {
    server, busy: () => !!s.job?.running,
    listen: (port = 0) => new Promise((ok, no) => { server.once("error", no); server.listen(port, "127.0.0.1", () => ok(`http://127.0.0.1:${server.address().port}/#${secret}`)); }),
  };
}
