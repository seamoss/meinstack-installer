import test from "node:test";
import assert from "node:assert/strict";
import { fakeCloud } from "./install.test.js";
import { Cloud, KEEP, wrap } from "../src/aws.js";
import { latest, newer, notice, update, updateScript, VERSION, working } from "../src/update.js";
import { gzipSync } from "node:zlib";

const status = (holding = {}, ago = 20) => JSON.stringify({ checked_at: new Date(Date.now() - ago * 1000).toISOString(), holding });
const machine = (text, over) => { const c = fakeCloud(over), run = c.run; c.run = async function (...a) { const r = await run.apply(this, a); return a[1] === "what is running" ? text : r; }; return c; };
const go = async (cloud, box, over = {}) => {
  const said = [], asked = []; let saved = null;
  const done = await update(cloud, { name: "m", instance: "i-1", host: "h", ...box }, { mine: "0.3.0", release: null, say: (s) => said.push(s), ask: async (q) => { asked.push(q); return false; }, remember: async (b) => { saved = b; }, ...over });
  return { done, said, asked, saved };
};

test("versions compare as numbers", () => {
  assert.ok(newer("0.10.0", "0.9.9") && newer("1.0.0", "0.9.9") && newer("0.2.0", undefined));
  assert.ok(!newer("0.2.0", "0.2.0") && !newer("0.2.0", "0.10.0") && !newer(undefined, "0.2.0"));
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});
test("the latest release: one safe line, and silence when GitHub can't be read", async () => {
  const as = (body, ok = true) => latest(async () => new Response(JSON.stringify(body), { status: ok ? 200 : 403 }));
  assert.deepEqual(await as({ tag_name: "v0.4.0", body: "Fixes the \u001b[31midle guard.\r\nMore" }), { version: "0.4.0", note: "Fixes the [31midle guard." });
  assert.equal(await as({ tag_name: "v1; rm -rf /" }), null); assert.equal(await as({}, false), null);
  assert.equal(await latest(async () => { throw new Error("offline"); }), null);
  let sent; await latest(async (url, o) => { sent = [url, o.headers]; return new Response("{}"); });
  assert.deepEqual(sent, ["https://api.github.com/repos/seamoss/meinstack-installer/releases/latest", { accept: "application/vnd.github+json", "user-agent": "meinstack" }]);
});
test("status only speaks up when there is something to do", () => {
  assert.match(notice({ version: "0.3.0" }, { version: "0.4.0", note: "Fixes it." }, "0.3.0"), /0\.4\.0 is available: Fixes it\.\n.*#v0\.4\.0/);
  assert.match(notice({}, null, "0.3.0"), /older version.*meinstack update/);
  assert.equal(notice({ version: "0.3.0" }, { version: "0.3.0" }, "0.3.0"), null); assert.equal(notice({ version: "0.3.0" }, null, "0.3.0"), null);
});
test("anything the guard can't say counts as running", () => {
  assert.equal(working(status()), null); assert.equal(working(status({ keep_warm: ["busy", "until 5"] })), null);
  assert.match(working(status({ t3: ["busy", "1 agent run"] })), /1 agent run/); assert.match(working(status({ docker: ["unknown", "x"] })), /docker/);
  for (const bad of ["", "{}", "null", status({}, 900)]) assert.match(working(bad), /can't say/);
});
test("an update runs once, asks when busy, and records the version only when it worked", async () => {
  const cloud = machine(status());
  const r = await go(cloud, { version: "0.2.0" });
  assert.equal(r.done, true); assert.deepEqual(cloud.log, ["what is running", "update"]); assert.equal(r.saved.version, "0.3.0"); assert.equal(r.asked.length, 0);
  const same = machine(status()); assert.equal((await go(same, r.saved)).done, false); assert.deepEqual(same.log, []);
  const busy = machine(status({ t3: ["busy", "1 agent run"] }));
  const no = await go(busy, {}); assert.equal(no.asked.length, 1); assert.deepEqual(busy.log, ["what is running"]); assert.equal(no.saved, null);
  assert.equal((await go(busy, {}, { ask: async () => true })).done, true);
  const broken = machine(status()); const run = broken.run; broken.run = async (...a) => { if (a[1] === "update") throw new Error("no"); return run.apply(broken, a); };
  let saved = false; await assert.rejects(go(broken, {}, { remember: async () => { saved = true; } }), /no/); assert.equal(saved, false);
});
test("an old program, or a machine that is off, changes nothing", async () => {
  const cloud = machine(status());
  await assert.rejects(go(cloud, {}, { release: { version: "0.4.0" } }), /#v0\.4\.0/);
  await assert.rejects(go(cloud, { version: "0.5.0" }), /newer than this one/);
  await assert.rejects(go(machine(status(), { async machine() { return { state: "stopped" }; } }), {}), /meinstack start/);
  assert.deepEqual(cloud.log, []);
});
test("the phone page keeps its password, and one that is already current is fine", async () => {
  const cloud = machine(status()); cloud.phone = { PasswordHash: "old" };
  await go(cloud, {}); assert.equal(cloud.phone.PasswordHash, KEEP); assert.ok(cloud.log.includes("phone page reports"));
  const real = new Cloud({ keys: { accessKeyId: "a", secretAccessKey: "b" } }, "us-west-2"), sent = [];
  real.stack = async () => ({ status: "UPDATE_COMPLETE", out: { Url: "u" } });
  real.cf = { send: async (c) => { sent.push(c); throw new Error("No updates are to be performed."); } };
  assert.deepEqual(await real.deployStack("m-phone", {}, { A: 1, PasswordHash: KEEP }), { Url: "u" });
  assert.deepEqual(sent[0].input.Parameters, [{ ParameterKey: "A", ParameterValue: "1" }, { ParameterKey: "PasswordHash", UsePreviousValue: true }]);
});
test("the update fits in one command", () => assert.ok(wrap(gzipSync(updateScript()).toString("base64")).length < 60_000));
