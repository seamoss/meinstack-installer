import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.MEINSTACK_HOME = mkdtempSync(join(tmpdir(), "ms-"));
const { filesScript, install, STEPS } = await import("../src/install.js");
const { template } = await import("../src/template.js");
const { explain, wrap } = await import("../src/aws.js");
const { Tailscale } = await import("../src/tailscale.js");
const { askAll, safeLink } = await import("../src/ask.js");
const { describe, localTailscale } = await import("../src/local.js");
const { uninstall } = await import("../src/cli.js");
const { VERSION } = await import("../src/update.js");

export function fakeCloud(over = {}) {
  const log = [];
  return { log, secrets: {}, async partOf() { return "role-1"; },
    async deployStack(name, body, params) { log.push("deploy " + name); this.phone = params; return { Url: "https://abc.lambda-url.us-west-2.on.aws/" }; },
    async stack(name) { return (name.endsWith("-phone") ? this.phone : this.made) ? { id: "arn:x", status: "CREATE_COMPLETE", out: {} } : null; },
    async createStack() { log.push("create"); this.made = true; },
    async waitStack() { return { out: { InstanceId: "i-1", DataVolumeId: "vol-1", BedrockRole: "arn:role" } }; },
    async machine() { return { state: "running" }; }, async waitReachable() {}, async start() { log.push("start"); }, async stop() { log.push("stop"); }, async waitMachine() {},
    async putSecret(_, n, v) { this.secrets[n] = v; }, async dropSecrets() { log.push("drop"); this.secrets = {}; },
    async deleteStack(name) { log.push("delete " + name); }, async snapshots() { return [{ SnapshotId: "snap-1" }]; }, async deleteSnapshot(s) { log.push(s); },
    async run(_, title, script) {
      log.push(title); (this.scripts ||= []).push(script);
      if (title === "look at sign-ins") return [...script.matchAll(/echo "(\w+) /g)].map(([, id]) => `${id} ${JSON.stringify(this.asks?.(id) || { state: "done" })}`).join("\n");
      if (title === "Bedrock") return "Bedrock: us.amazon.ergo-1.0 answered\n";
      if (title === "join Tailscale") return 'hi\nRESULT {"node":"n1","host":"meinstack.tail1.ts.net"}\n';
      if (title === "pairing link") return "Pair: https://meinstack.tail1.ts.net/pair#token=abc123\n";
      return title === "start T3" ? "Claude: key saved\nT3 answers\n" : "";
    }, ...over };
}
const fakeTs = () => ({ kept: null, async prepare() {}, async joinKey() { return "tskey-auth-one"; }, async keepForever(n) { this.kept = n; } });
const choices = { name: "meinstack", region: "us-west-2", login: { profile: "p" }, size: "m7i.xlarge", keys: { claude: "sk-ant-oat-SECRET", codex: "" } };

test("a full setup runs every step, saves no key and gives a link", async () => {
  const cloud = fakeCloud(), ts = fakeTs(), saved = [], states = [];
  const r = await install({ cloud, tailscale: ts, choices, on: (i, s) => states.push(i + s), remember: async (b) => saved.push(JSON.stringify(b)) });
  assert.equal(r.link, "https://meinstack.tail1.ts.net/pair#token=abc123");
  assert.match(r.qr, /<svg/);
  for (const [id] of STEPS) assert.ok(states.includes(id + "done") || (["bedrock", "signin", "phone"].includes(id) && states.includes(id + "skip")), id);
  assert.equal(ts.kept, "n1");
  assert.ok(!saved.join().includes("SECRET") && !cloud.scripts.join().includes("SECRET") && !cloud.scripts.join().includes("tskey"));
  assert.deepEqual(JSON.parse(saved.at(-1)), { name: "meinstack", region: "us-west-2", profile: "p", instance: "i-1", volume: "vol-1", bedrockRole: "arn:role", host: "meinstack.tail1.ts.net", expires: null, version: VERSION });
});
test("without a token the owner adds the machine, and each chosen agent is set up", async () => {
  const cloud = fakeCloud(), details = {}, cards = [], secrets = [];
  const put = cloud.putSecret; cloud.putSecret = function (s, n, v) { secrets.push([n, v]); return put.call(this, s, n, v); };
  await install({ cloud, tailscale: null, cards, every: 1, remember: async () => {}, on: (i, s, d) => { details[i] = d; },
    choices: { ...choices, plans: ["claude", "mistral"], bedrock: true, keys: { openrouter: "sk-or-1" } } });
  assert.deepEqual(cards.map((c) => c.id + c.state), ["tailscaledone", "httpsdone", "claudedone", "mistraldone"]);
  assert.deepEqual(secrets, [["agents", JSON.stringify({ keys: { openrouter: "sk-or-1" }, agents: ["opencode", "mistral"] })]]);
  const tools = cloud.scripts[cloud.log.filter((x) => !["create"].includes(x)).indexOf("tools")];
  assert.match(tools, /WITH_OPENCODE='1'\nexport WITH_MISTRAL='1'/);
  assert.match(details.bedrock, /answered/);
});
test("sign-ins: paste goes by secret, retry and skip work, Tailscale can't be skipped, odd links are refused", async () => {
  const cloud = fakeCloud(), cards = [], actions = []; let round = 0, pasted = false;
  const put = cloud.putSecret; cloud.putSecret = function (s, n, v) { pasted = v; return put.call(this, s, n, v); };
  cloud.asks = (id) => {
    if (id === "claude") return pasted ? { state: "done" } : { state: "waiting", url: "https://claude.ai/oauth?x", paste: true };
    if (id === "codex") return { state: "failed", message: "no" };
    return round > 3 ? { state: "done" } : { state: "waiting", url: "https://evil.test/a" };
  };
  const look = cloud.run; cloud.run = function (...a) { if (a[1] === "look at sign-ins" && ++round === 2) actions.push({ id: "tailscale", do: "skip" }, { id: "codex", do: "retry" }, { id: "claude", do: "paste", code: "CODE#1" }); if (round === 3) actions.push({ id: "codex", do: "skip" });
    if (a[1] === "look at sign-ins" && round === 2) assert.equal(cards.find((c) => c.id === "tailscale").url, null); return look.apply(this, a); };
  const r = await askAll({ cloud, box: { name: "m", instance: "i" }, region: "r", ids: ["tailscale", "claude", "codex"], cards, actions, every: 1 });
  assert.deepEqual(r, { claude: "done", codex: "skipped", tailscale: "done" });
  assert.equal(pasted, "CODE#1"); assert.ok(!cloud.scripts.join().includes("CODE#1")); assert.ok(cloud.log.includes("retry sign-in"));
  assert.equal(safeLink("codex", "https://auth.openai.com@evil.test/"), null); assert.equal(safeLink("github", "http://github.com/x"), null);
});
test("Tailscale on this computer", async () => {
  assert.deepEqual(await localTailscale(async () => null), { installed: false, on: false });
  assert.deepEqual(describe({ BackendState: "Running", Self: { UserID: 1 }, User: { 1: { LoginName: "me" } } }), { installed: true, on: true, who: "me" });
  assert.equal(describe({ BackendState: "Stopped" }).on, false);
});
test("a failure names its step, clears the secrets, and the next run does not create twice", async () => {
  const cloud = fakeCloud(); const good = cloud.run; let broken = true;
  cloud.run = function (...a) { if (broken && a[1] === "tools") throw new Error("no"); return good.apply(this, a); };
  const go = () => install({ cloud, tailscale: fakeTs(), choices, on() {}, remember: async () => {} });
  await assert.rejects(go, (e) => e.step === "tools");
  assert.deepEqual(cloud.secrets, {});
  broken = false; await go();
  assert.equal(cloud.log.filter((x) => x === "create").length, 1);
});
test("an unhealthy old stack is not touched", async () => {
  const cloud = fakeCloud({ async stack() { return { status: "DELETE_FAILED" }; } });
  await assert.rejects(install({ cloud, tailscale: fakeTs(), choices, on() {}, remember: async () => {} }), /not healthy/);
});
test("uninstall needs the name, and keeps the disk copy unless told otherwise", async () => {
  const box = { name: "meinstack", instance: "i-1", volume: "vol-1" };
  const go = async (answer, deleteData) => { const cloud = fakeCloud(); cloud.made = true; let gone = false; await uninstall(cloud, box, { deleteData, ask: async () => answer, say() {}, forget: async () => { gone = true; } }); return [cloud.log, gone]; };
  assert.deepEqual(await go("yes", true), [[], false]);
  const [kept] = await go("meinstack", false); assert.ok(kept.includes("delete meinstack") && !kept.includes("snap-1") && kept.indexOf("stop") < kept.indexOf("delete meinstack"));
  assert.ok((await go("meinstack", true))[0].includes("snap-1"));
});
test("the machine takes no connections, cannot be deleted by a shutdown, and fits AWS's limits", () => {
  const r = template().Resources;
  assert.equal(r.Firewall.Properties.SecurityGroupIngress, undefined);
  assert.equal(r.Host.Properties.InstanceInitiatedShutdownBehavior, "stop");
  assert.equal(r.DataDisk.DeletionPolicy, "Snapshot");
  assert.ok(JSON.stringify(template()).length < 51200);
  assert.ok(r.Host.Properties.UserData["Fn::Base64"]["Fn::Join"][1].join("").length < 15000);
});
test("scripts survive the trip through sh, and errors come back", () => {
  const go = (s) => execFileSync("sh", ["-c", wrap(gzipSync(s).toString("base64"))], { encoding: "utf8", stdio: "pipe" });
  assert.equal(go(`set -o pipefail; echo "it's $((1+1))"`), "it's 2\n");
  assert.throws(() => go("exit 3"), (e) => e.status === 3);
  assert.ok(wrap(gzipSync(filesScript()).toString("base64")).length < 60_000);
  assert.ok(gunzipSync(gzipSync(filesScript())).toString().includes("agent_guard.py"));
});
test("AWS errors say what to do", () => {
  assert.match(explain(new Error("You have requested more vCPU capacity than your current vCPU limit of 1 allows")), /Service Quotas/);
  assert.match(explain(new Error("User: x is not authorized to perform: iam:CreateRole on y")), /iam:CreateRole.*administrator/);
});
test("Tailscale: turns on only what is off, and asks for a single-use key", async () => {
  const calls = [];
  const ts = new Tailscale("t", async (url, o) => { calls.push([o.method, url.split("v2")[1], o.body && JSON.parse(o.body)]);
    return new Response(JSON.stringify(url.endsWith("settings") ? { httpsEnabled: false } : url.endsWith("preferences") ? { magicDNS: true } : { key: "k" })); });
  await ts.prepare(); await ts.joinKey();
  assert.deepEqual(calls.filter((c) => c[0] === "PATCH"), [["PATCH", "/tailnet/-/settings", { httpsEnabled: true }]]);
  assert.ok(!calls.some((c) => c[0] === "POST" && c[1].includes("dns")));
  assert.equal(calls.at(-1)[2].capabilities.devices.create.reusable, false);
  await assert.rejects(new Tailscale("t", async () => new Response("{}", { status: 401 })).check(), /did not accept/);
});
test("the phone page is a stack of its own, and setup finishes without it if it fails", async () => {
  const cloud = fakeCloud(), saved = [];
  const go = (c) => install({ cloud: c, tailscale: fakeTs(), on: () => {}, remember: async (b) => saved.push(JSON.stringify(b)), choices: { ...choices, phone: true } });
  const { phone } = await go(cloud);
  assert.match(phone.password, /^([a-z2-9]{4}-){3}[a-z2-9]{4}$/); assert.equal(phone.url, "https://abc.lambda-url.us-west-2.on.aws");
  assert.deepEqual([cloud.phone.InstanceId, cloud.phone.HostRole, cloud.phone.ReportName], ["i-1", "role-1", "/meinstack/meinstack/status"]);
  assert.ok(![saved, cloud.scripts, JSON.stringify(cloud.phone)].join().includes(phone.password), "the password is only shown");
  assert.match(saved.at(-1), /lambda-url/);
  const r = await go(fakeCloud({ async deployStack() { throw new Error("no luck"); } }));
  assert.equal(r.phone.error, "no luck"); assert.ok(r.link);
  assert.ok(await uninstall(cloud, { name: "meinstack", instance: "i-1", volume: "v" }, { ask: async () => "meinstack", say: () => {}, forget: async () => {} }));
  assert.ok(cloud.log.indexOf("delete meinstack-phone") < cloud.log.indexOf("delete meinstack") && cloud.log.includes("delete meinstack-phone"));
});
