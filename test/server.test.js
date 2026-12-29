import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { setupServer } from "../src/server.js";
import { progress } from "../src/progress.js";

const size = (type, problem = null) => ({ type, cpus: 4, memory: 16, usd: 0.2, exact: true, zones: ["us-west-2b"], problem });
function deps(over = {}) {
  return { seen: {}, profiles: async () => ["work"], saveProfile: async () => {}, config: { load: async () => null }, pair: async () => ({ link: "l" }), localTailscale: async () => ({ installed: true, on: true, who: "me" }), reaches: async () => true,
    cloud: () => ({ identity: async () => ({ account: "1", name: "me" }), mayCreate: async () => {}, sizes: async () => [size("m7i.xlarge"), size("m7i.2xlarge", "Needs a paid AWS plan")] }),
    tailscale: () => ({ check: async () => ({ needs: [] }) }),
    async install(o) { this.seen.choices = o.choices; o.on("join", "done"); return { link: "l", qr: "<svg/>", expires: "2027-06-27" }; }, ...over };
}
async function start(d) {
  const app = setupServer(d), url = await app.listen(), [base, secret] = url.split("/#");
  const call = async (name, body, headers = {}) => { const r = await fetch(`${base}/api/${name}`, { method: "POST", headers: { "x-setup": secret, ...headers }, body: JSON.stringify(body || {}) }); return [r.status, await r.json()]; };
  return { base, call, close: () => app.server.close() };
}

test("only the page we opened can use it", async () => {
  const s = await start(deps());
  try {
    assert.equal((await s.call("state", {}, { "x-setup": "wrong" }))[0], 403);
    assert.equal((await fetch(s.base + "/api/state")).status, 404);
    const status = await new Promise((ok) => request(s.base + "/", { headers: { host: "evil.test" } }, (r) => { r.resume(); ok(r.statusCode); }).end());
    assert.equal(status, 403);
    assert.equal((await fetch(s.base + "/fonts/..%2f..%2fpackage.json")).status, 404);
    assert.equal((await s.call("constructor"))[0], 404);
    const page = await fetch(s.base + "/"); assert.equal(page.status, 200); assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  } finally { s.close(); }
});
test("steps are checked in order, and choices are passed on", async () => {
  const d = deps(), s = await start(d);
  const go = { size: "m7i.xlarge", disk: "100", idle: "60", keys: { claude: " sk-ant-oat01-abcdefgh " } };
  try {
    assert.match((await s.call("launch", go))[1].error, /AWS first/);
    assert.match((await s.call("aws", { profile: "nope" }))[1].error, /list/);
    assert.match((await s.call("aws", { accessKeyId: "x" }))[1].error, /AKIA/);
    assert.equal((await s.call("aws", { profile: "work" }))[0], 200);
    assert.deepEqual((await s.call("tailscale", { token: "" }))[1], { needs: [] });
    assert.match((await s.call("launch", { ...go, plans: ["openrouter"] }))[1].error, /no plan/);
    assert.match((await s.call("tailscale", { token: "tskey-auth-abcdefghijk" }))[1].error, /join key/);
    assert.equal((await s.call("tailscale", { token: "tskey-api-abcdefghijk" }))[0], 200);
    assert.match((await s.call("launch", { ...go, size: "m7i.2xlarge" }))[1].error, /paid/);
    assert.match((await s.call("launch", { ...go, idle: "5" }))[1].error, /turn itself off/);
    assert.match((await s.call("launch", { ...go, keys: { codex: "two words here" } }))[1].error, /codex/);
    assert.equal((await s.call("launch", go))[0], 200);
    assert.equal(d.seen.choices.keys.claude, "sk-ant-oat01-abcdefgh"); assert.equal(d.seen.choices.zone, "us-west-2b");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await s.call("progress"))[1].result.link, "l");
    d.config.load = async () => ({ host: "h" }); await s.call("pair");
    assert.equal((await s.call("progress"))[1].result.expires, "2027-06-27", "a new link keeps the Tailscale date");
  } finally { s.close(); }
});
test("a failed step is shown and can be tried again", async () => {
  let n = 0;
  const s = await start(deps({ async install(o) { o.on("tools", "run"); if (!n++) throw Object.assign(new Error("broke"), { step: "tools" }); return { link: "l" }; } }));
  const go = { size: "m7i.xlarge", disk: 100, idle: "off" };
  try {
    await s.call("aws", { profile: "work" }); await s.call("tailscale", { token: "tskey-api-abcdefghijk" });
    await s.call("launch", go); await new Promise((r) => setTimeout(r, 20));
    const [, p] = await s.call("progress"); assert.equal(p.error, "broke"); assert.equal(p.steps.find((x) => x.id === "tools").state, "fail");
    assert.equal((await s.call("launch", go))[0], 200);
  } finally { s.close(); }
});
test("sign-in answers are checked and passed on", async () => {
  let given; const s = await start(deps({ install(o) { given = o; o.cards.push({ id: "claude", state: "waiting", skip: true }, { id: "tailscale", state: "waiting", skip: false }); return new Promise(() => {}); } }));
  try {
    await s.call("aws", { profile: "work" });
    await s.call("launch", { size: "m7i.xlarge", disk: 100, idle: "60", plans: ["claude"], bedrock: true, keys: { claude: "ignored-because-plan" } });
    assert.deepEqual([given.choices.plans, given.choices.keys, given.choices.bedrock, given.tailscale], [["claude"], {}, true, null]);
    assert.equal((await s.call("progress"))[1].cards.length, 2);
    assert.match((await s.call("answer", { id: "tailscale", do: "skip" }))[1].error, /needed/);
    assert.match((await s.call("answer", { id: "claude", do: "paste", code: "a b" }))[1].error, /whole code/);
    assert.match((await s.call("answer", { id: "nope", do: "skip" }))[1].error, /over/);
    assert.equal((await s.call("answer", { id: "claude", do: "paste", code: "abcdefgh#1" }))[0], 200);
    assert.deepEqual(given.actions, [{ id: "claude", do: "paste", code: "abcdefgh#1" }]);
    assert.deepEqual((await s.call("local"))[1], { installed: true, on: true, who: "me", reaches: false });
  } finally { s.close(); }
});
test("the bar only moves forward, ignores skipped steps, and is full only at the end", () => {
  const at = (...states) => progress(["stack", "tools", "phone", "pair"].map((id, i) => ({ id, state: states[i], started: 1 })), 60_000);
  assert.equal(at("wait", "wait", "wait", "wait"), 0); assert.equal(at("done", "done", "skip", "done"), 1); assert.equal(at("skip", "skip", "skip", "skip"), 0);
  const order = [at("run", "wait", "wait", "wait"), at("done", "wait", "wait", "wait"), at("done", "run", "wait", "wait"), at("done", "done", "run", "wait"), at("done", "done", "done", "run")];
  assert.deepEqual(order, order.toSorted((a, b) => a - b)); assert.ok(order[0] > 0 && order.at(-1) < 1);
  assert.equal(progress([{ id: "signin", state: "run", started: 1 }], 9e6), 0, "waiting for the owner is not progress");
  assert.ok(progress([{ id: "tools", state: "run", started: 1 }], 9e9) <= 0.95, "a slow step never looks finished");
});
