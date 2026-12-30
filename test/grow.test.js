import test from "node:test";
import assert from "node:assert/strict";
import { fakeCloud } from "./install.test.js";
import { explain } from "../src/aws.js";
import { grow } from "../src/grow.js";

const box = { instance: "i-1", volume: "vol-1" };
async function go(want, { yes = true, size = 100, changing = false, state = "running", over = {} } = {}) {
  const cloud = fakeCloud({ async volume() { return { size, changing }; }, async growVolume(id, gb) { this.log.push(`grow ${id} ${gb}`); }, async machine() { return { state }; }, ...over }), run = cloud.run;
  cloud.run = async function (...a) { const r = await run.apply(this, a); return a[1] === "disk space" ? " 45%  83\n" : r; };
  const said = [], asked = [], done = await grow(cloud, box, { want, say: (s) => said.push(s), ask: async (q) => { asked.push(q); return yes; } });
  return { cloud, said: said.join("\n"), asked, done };
}
test("grow: asks with the price, grows once, then uses the space", async () => {
  const r = await go("200");
  assert.deepEqual(r.cloud.log, ["grow vol-1 200", "use the new space", "disk space"]);
  assert.match(r.asked[0], /100 to 200 GB.*\$8\.00 a month/s); assert.match(r.said, /200 GB: 45% used, 83 GB free/);
  assert.ok(r.cloud.scripts[0].includes(String(200 * 2 ** 30)));
  const no = await go("200", { yes: false }); assert.deepEqual(no.cloud.log, []);
});
test("grow: without a size it only looks, and the same size finishes a run that was cut off", async () => {
  const look = await go(undefined); assert.deepEqual(look.cloud.log, ["disk space"]); assert.match(look.said, /45% used/);
  assert.match((await go(undefined, { state: "stopped" })).said, /is 100 GB\./);
  const again = await go("100", { changing: true }); assert.deepEqual(again.cloud.log, ["use the new space", "disk space"]); assert.equal(again.asked.length, 0);
});
test("grow: refuses what can't work before touching AWS", async () => {
  const over = { async growVolume() { assert.fail("grew"); } };
  for (const bad of ["50", "1001", "0", "2e3", "200GB", "1.5", ""]) await assert.rejects(go(bad, { over }), /from 101 to 1000/, bad);
  await assert.rejects(go("200", { over, state: "stopped" }), /meinstack start/);
  await assert.rejects(go("200", { over, changing: true }), /still finishing/);
  assert.match(explain(Object.assign(new Error("x"), { name: "VolumeModificationRateExceeded" })), /again later/);
});
