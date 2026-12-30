// The setup itself, step by step. Every step can be repeated, so a run that is cut off carries on.
import { readFileSync } from "node:fs";
import QRCode from "qrcode";
import { secretPath } from "./template.js";
import * as config from "./config.js";
import { explain } from "./aws.js";
import { askAll } from "./ask.js";
import { phone } from "./phone.js";
import { VERSION } from "./update.js";

const HOST = new URL("../host/", import.meta.url);
const read = (f) => readFileSync(new URL(f, HOST), "utf8");
export const hostScript = read;
export const LIB = "/usr/local/lib/meinstack";
const FILES = ["agent_guard.py", "workstation_update.py", "take_secret.py", "agent_keys.py", "ask.py", "role_creds.py", "opencode_config.py", "agent-notes.md", "ws-lease"];

export const STEPS = [
  ["stack", "Create the machine in AWS"],
  ["boot", "First start"],
  ["join", "Join your private network"],
  ["tools", "Install T3, Docker and the agents"],
  ["t3", "Start T3"],
  ["guard", "Turn on the idle guard"],
  ["bedrock", "Connect Bedrock models"],
  ["signin", "Sign in your agents"],
  ["phone", "Make your phone page"],
  ["pair", "Make your pairing link"],
];

const quote = (v) => `'${String(v).replaceAll("'", `'\\''`)}'`;
const withVars = (vars, script) => Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}\n`).join("") + script;

export function filesScript() {
  // All of them are written first and then moved into place, so a timer never reads half a file.
  return `set -euo pipefail\ninstall -d ${LIB}\nrm -rf ${LIB}/.new\ninstall -d ${LIB}/.new\n` + FILES.map((f) =>
    `base64 -d > ${LIB}/.new/${f} <<'B64'\n${Buffer.from(read(f)).toString("base64").replace(/(.{76})/g, "$1\n")}\nB64\nchmod 644 ${LIB}/.new/${f}\n`).join("") +
    `mv -f ${LIB}/.new/* ${LIB}/\nrmdir ${LIB}/.new\n`;
}

const PAIR = (host) => `set -euo pipefail
cd /home/agent
runuser -u agent -- env -i HOME=/home/agent USER=agent LOGNAME=agent PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR=/run/user/2000 \\
  t3 auth pairing create --ttl 15m --label "MeinStack setup" --base-url ${quote("https://" + host)}`;

/** A one-time link that lets a device into T3, and its QR code. */
export async function pair(cloud, box) {
  const out = await cloud.run(box.instance, "pairing link", PAIR(box.host), 60);
  const link = /https:\/\/\S+\/pair#token=[^\s"']+/.exec(out)?.[0];
  if (!link) throw new Error("T3 did not give a pairing link. Try again, or run `meinstack pair`.");
  return { link, qr: await QRCode.toString(link, { type: "svg", margin: 1, color: { dark: "#040608", light: "#e9f2f6" } }) };
}

/**
 * choices: {name, region, login: {profile}, size, zone, disk, idle, email, budget,
 *   keys: {claude, codex, mistral, openrouter, github}, plans: ["claude", ...] to sign in by link, bedrock: true, phone: true for a page that starts it from a phone}
 * tailscale: only when the owner gave a token; without one they add the machine by pressing a link.
 * on(step, state, detail): state is "run", "done", "skip" or "fail"
 */
export async function install({ cloud, tailscale, choices, on, cards = [], actions = [], remember = config.save, every }) {
  const { name, keys = {}, bedrock = false, signedIn = new Set() } = choices;
  const plans = (choices.plans || []).filter((p) => !signedIn.has(p)); // done before a later step failed
  const given = Object.fromEntries(Object.entries(keys).filter(([, v]) => v));
  const vars = { REGION: choices.region, PREFIX: secretPath(name) };
  const box = { name, region: choices.region, profile: choices.login?.profile || null };
  const wants = (agent) => choices.plans?.includes(agent) || !!given[agent];
  const agents = [...(bedrock || given.openrouter ? ["opencode"] : []), ...(wants("mistral") ? ["mistral"] : [])];
  const ask = (ids) => askAll({ cloud, box, region: choices.region, ids, cards, actions, every });
  let at;
  const step = async (id, work) => {
    at = id;
    on(id, "run");
    const detail = await work((d) => on(id, "run", d));
    on(id, "done", typeof detail === "string" ? detail : undefined);
  };
  for (const [id, wanted] of [["bedrock", bedrock], ["signin", plans.length], ["phone", choices.phone]]) if (!wanted) on(id, "skip"); // first, so the list and the bar are right from the start
  try {
    await step("stack", async (say) => {
      const old = await cloud.stack(name);
      if (old && !/^CREATE_(COMPLETE|IN_PROGRESS)$/.test(old.status)) throw new Error(`AWS already has a stack called "${name}" that is not healthy (${old.status}). Remove it with \`meinstack uninstall\`, then try again.`);
      if (!old) await cloud.createStack(name, choices);
      await remember(box); // from here on there is something to uninstall
      const done = await cloud.waitStack(name, "CREATE_COMPLETE", (n, of) => say(`${n} of ${of} parts`));
      box.instance = done.out.InstanceId;
      box.volume = done.out.DataVolumeId;
      box.bedrockRole = done.out.BedrockRole;
      await remember(box);
    });
    await step("boot", async () => {
      if ((await cloud.machine(box.instance)).state === "stopped") await cloud.start(box.instance);
      await cloud.waitReachable(box.instance);
      await cloud.run(box.instance, "first start", `cloud-init status --wait >/dev/null || true
[ -e /var/lib/agent-bootstrap-done ] || { tail -15 /var/log/cloud-init-output.log >&2; exit 1; }`, 600);
      await cloud.run(box.instance, "files", filesScript(), 60);
    });
    await step("join", async () => {
      if (tailscale) {
        await tailscale.prepare();
        await cloud.putSecret(name, "tailscale", await tailscale.joinKey());
      } else await ask(["tailscale"]);
      const out = await cloud.run(box.instance, "join Tailscale", withVars({ ...vars, HOSTNAME_WANTED: name, WITH_KEY: tailscale ? 1 : 0 }, read("join-tailnet.sh")), 180);
      const me = JSON.parse(/^RESULT (.*)$/m.exec(out)[1]);
      box.host = me.host;
      box.expires = tailscale ? null : me.expires || null; // Tailscale's own reminder to sign in again
      await remember(box);
      if (tailscale) await tailscale.keepForever(me.node);
      await ask(["https"]);
      return me.host;
    });
    await step("tools", () => cloud.run(box.instance, "tools", withVars({ WITH_OPENCODE: agents.includes("opencode") ? 1 : 0, WITH_MISTRAL: agents.includes("mistral") ? 1 : 0 }, read("install-tools.sh")), 1200).then(() => undefined));
    await step("t3", async () => {
      const any = Object.keys(given).length + agents.length > 0;
      if (any) await cloud.putSecret(name, "agents", JSON.stringify({ keys: given, agents }));
      const out = await cloud.run(box.instance, "start T3", withVars({ ...vars, HAS_KEYS: any ? 1 : 0 }, read("start-t3.sh")), 420);
      return out.split("\n").filter((l) => /^(Claude|Codex|Mistral|OpenRouter|GitHub):/.test(l)).join(". ") || undefined;
    });
    await step("guard", () => cloud.run(box.instance, "idle guard", read("install-guard.sh"), 180).then(async () => {
      box.version = VERSION; // so `meinstack update` knows what is on the machine
      await remember(box);
    }));
    if (bedrock) await step("bedrock", async () => {
      const out = await cloud.run(box.instance, "Bedrock", withVars({ REGION: choices.region, BEDROCK_ROLE: box.bedrockRole }, read("bedrock.sh")), 420);
      return /^Bedrock: (.*)$/m.exec(out)?.[1];
    });
    if (plans.length) await step("signin", async () => {
      const done = await ask(plans);
      // So T3 notices who is signed in now.
      await cloud.run(box.instance, "restart T3", "runuser -u agent -- env XDG_RUNTIME_DIR=/run/user/2000 systemctl --user restart t3code.service; sleep 6", 60);
      for (const p of plans) if (done[p] === "done") signedIn.add(p);
      const left = plans.filter((p) => done[p] !== "done").length;
      return left ? `${left} skipped` : undefined;
    });
    let page = null;
    if (choices.phone) await step("phone", async () => { // the workstation is fine without it, so a failure here does not stop the setup
      try { page = await phone(cloud, box); } catch (e) { page = { error: explain(e) }; return "Didn't work"; }
      box.phone = page.url;
      await remember(box);
    });
    let link;
    await step("pair", async () => { link = await pair(cloud, box); });
    return { ...link, host: box.host, expires: box.expires, phone: page };
  } catch (e) {
    e.step = at;
    throw e;
  } finally {
    await cloud.dropSecrets(name).catch(() => {}); // the machine deletes what it reads; this is for a run that was cut off
  }
}
