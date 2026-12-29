import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { code, newPassword, passwordHash, phoneTemplate } from "../src/phone.js";
const require = createRequire(import.meta.url);
const { make, hash } = require("../phone/index.cjs");

const HOST = "abc.lambda-url.us-west-2.on.aws", iso = (ago) => new Date(Date.now() - ago * 1000).toISOString().slice(0, 19) + "Z", secs = () => Math.floor(Date.now() / 1000);
function setup(over = {}) {
  const password = newPassword(), log = [];
  const guard = { mode: "live", idle_seconds: 600, idle_limit_seconds: 3600, checked_at: iso(20), holding: {} };
  const m = { state: "running", type: "m7i.xlarge", launched: secs() - 3000, tags: { Name: "ws", IdleStop: "60" }, ...over };
  const aws = { machine: async () => m, report: async () => JSON.stringify(guard), start: async () => log.push("start"), stop: async () => log.push("stop"), tag: async (k, v) => log.push([k, v]) };
  const env = { PASSWORD_HASH: passwordHash(password), HOST: "ws.tail1.ts.net" }, app = make(env, aws, { page: "<p>", font: "AAAA" });
  let cookies = [];
  const call = async (path, body, headers) => { const r = await app({ rawPath: path, cookies, headers: body ? { origin: "https://" + HOST, "content-type": "application/json", ...headers } : {}, body: body && JSON.stringify(body), requestContext: { domainName: HOST, http: { method: body ? "POST" : "GET" } } });
    return { code: r.statusCode, cookies: r.cookies, data: r.headers["content-type"] === "application/json" ? JSON.parse(r.body) : r.body }; };
  return { password, log, m, guard, aws, env, call, as: (c) => { cookies = c; }, async enter() { const r = await call("/api/sign-in", { password }); cookies = [r.cookies[0].split(";")[0]]; return r; } };
}

test("nothing works without the password, or from another site", async () => {
  const p = setup();
  assert.equal((await p.call("/")).code, 200);
  for (const [path, body] of [["/api/status"], ["/api/start", {}], ["/api/stop", { force: true }], ["/api/keep", { hours: 1 }], ["/api/nope", {}]]) assert.equal((await p.call(path, body)).code, 401, path);
  for (const password of ["", "aaaa-aaaa-aaaa-aaaa", null, { a: 1 }]) assert.equal((await p.call("/api/sign-in", { password })).code, 401);
  const r = await p.enter(); assert.equal(r.code, 200); assert.match(r.cookies[0], /^__Host-s=.*Secure; HttpOnly; SameSite=Strict/);
  assert.equal((await p.call("/api/status")).code, 200);
  assert.equal((await p.call("/api/stop", { force: true }, { origin: "https://evil.test" })).code, 403);
  assert.equal((await p.call("/api/stop", { force: true }, { "content-type": "text/plain" })).code, 403);
  assert.equal((await p.call("/api/constructor", {})).code, 404);
  assert.deepEqual(p.log, []);
  const good = r.cookies[0].split(";")[0], sig = good.split(".")[1];
  for (const c of [`__Host-s=${secs() + 9e6}.${sig}`, good.slice(0, -2) + "xx", "__Host-s=", "__Host-s=."]) { p.as([c]); assert.equal((await p.call("/api/status")).code, 401, c); }
  p.as([good]); p.env.PASSWORD_HASH = passwordHash(newPassword()); assert.equal((await p.call("/api/status")).code, 401, "a new password signs devices out");
});
test("a password typed with capitals or without dashes still works", () => { const w = newPassword(); assert.equal(hash(w.toUpperCase().replaceAll("-", " ")), passwordHash(w)); });
test("status: only a fresh report counts", async () => {
  const p = setup(); await p.enter(); const doing = async () => (await p.call("/api/status")).data.doing;
  let d = await doing(); assert.deepEqual(d.busy, []); assert.ok(Math.abs(d.off_in - 2980) < 3, d.off_in);
  p.guard.holding = { t3: ["busy", "1 agent run"], docker: ["unknown", "x"] }; assert.deepEqual((await doing()).busy, [{ what: "t3", known: true, detail: "1 agent run" }, { what: "docker", known: false, detail: "x" }]);
  p.guard.mode = "on-request"; assert.equal((await doing()).off_in, null);
  p.guard.checked_at = iso(400); assert.equal(await doing(), null);
  p.guard.checked_at = iso(20); p.m.launched = secs() - 10; assert.equal(await doing(), null, "from before this start");
  p.aws.report = async () => "{}"; assert.equal(await doing(), null);
});
test("the buttons", async () => {
  const p = setup(); await p.enter();
  let r = await p.call("/api/stop", {}); assert.equal(r.code, 409); assert.equal(r.data.confirm, true); assert.deepEqual(p.log, []);
  await p.call("/api/stop", { force: true }); await p.call("/api/start", {}); assert.deepEqual(p.log, ["stop"], "already on, so nothing to start");
  for (const hours of [3, -1, "1", 9]) assert.equal((await p.call("/api/keep", { hours })).code, 409);
  await p.call("/api/keep", { hours: 2 }); const [k, v] = p.log.at(-1); assert.equal(k, "KeepWarmUntil"); assert.match(v, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/); assert.ok(Math.abs(Date.parse(v) / 1000 - secs() - 7200) < 3);
  await p.call("/api/stop-when-idle", {}); assert.equal(p.log.at(-1)[0], "StopRequested");
  p.m.state = "stopping"; assert.equal((await p.call("/api/start", {})).code, 409);
  p.m.state = "stopped"; assert.equal((await p.call("/api/start", {})).code, 200); assert.equal(p.log.at(-1), "start");
  p.aws.machine = async () => { throw Object.assign(new Error("secret detail"), { name: "UnauthorizedOperation" }); };
  r = await p.call("/api/start", {}); assert.equal(r.code, 502); assert.ok(!r.data.error.includes("secret"));
});
test("what goes to AWS fits, loads, and can only touch this machine", async () => {
  const t = phoneTemplate(); assert.ok(JSON.stringify(t).length < 51_200);
  for (const s of t.Resources.PageRole.Properties.Policies[0].PolicyDocument.Statement) assert.ok(s.Resource !== "*" || s.Action === "ec2:DescribeInstances");
  const dir = mkdtempSync(join(tmpdir(), "ph-")); writeFileSync(join(dir, "index.cjs"), code());
  const real = require(join(dir, "index.cjs")); assert.ok(!code().includes("@@")); assert.equal(typeof real.handler, "function");
});
