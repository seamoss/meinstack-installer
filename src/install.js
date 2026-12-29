// The setup itself, step by step. Every step can be repeated, so a run that is cut off carries on.
import { readFileSync } from "node:fs";
import QRCode from "qrcode";
import { secretPath } from "./template.js";
import * as config from "./config.js";

const HOST = new URL("../host/", import.meta.url);
const read = (f) => readFileSync(new URL(f, HOST), "utf8");
const LIB = "/usr/local/lib/meinstack";
const FILES = ["agent_guard.py", "workstation_update.py", "take_secret.py", "agent_keys.py", "agent-notes.md", "ws-lease"];

export const STEPS = [
  ["tailnet", "Get Tailscale ready"],
  ["stack", "Create the machine in AWS"],
  ["boot", "First start"],
  ["join", "Join your private network"],
  ["tools", "Install T3, Docker and the agents"],
  ["t3", "Start T3"],
  ["guard", "Turn on the idle guard"],
  ["pair", "Make your pairing link"],
];

const quote = (v) => `'${String(v).replaceAll("'", `'\\''`)}'`;
const withVars = (vars, script) => Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}\n`).join("") + script;

export function filesScript() {
  return `set -euo pipefail\ninstall -d ${LIB}\n` + FILES.map((f) =>
    `base64 -d > ${LIB}/${f} <<'B64'\n${Buffer.from(read(f)).toString("base64").replace(/(.{76})/g, "$1\n")}\nB64\nchmod 644 ${LIB}/${f}\n`).join("");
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
  return { link, qr: await QRCode.toString(link, { type: "svg", margin: 1, color: { dark: "#040608", light: "#e9f2f6" } }), expires: Date.now() + 15 * 60_000 };
}

/**
 * choices: {name, region, login: {profile}, size, zone, disk, idle, email, budget, keys: {claude, codex, github}}
 * on(step, state, detail): state is "run", "done" or "fail"
 */
export async function install({ cloud, tailscale, choices, on, remember = config.save }) {
  const { name, keys = {} } = choices;
  const given = Object.fromEntries(Object.entries(keys).filter(([, v]) => v));
  const vars = { REGION: choices.region, PREFIX: secretPath(name) };
  const box = { name, region: choices.region, profile: choices.login?.profile || null };
  let at;
  const step = async (id, work) => {
    at = id;
    on(id, "run");
    const detail = await work((d) => on(id, "run", d));
    on(id, "done", typeof detail === "string" ? detail : undefined);
  };
  try {
    await step("tailnet", () => tailscale.prepare());
    await step("stack", async (say) => {
      const old = await cloud.stack(name);
      if (old && !/^CREATE_(COMPLETE|IN_PROGRESS)$/.test(old.status)) throw new Error(`AWS already has a stack called "${name}" that is not healthy (${old.status}). Remove it with \`meinstack uninstall\`, then try again.`);
      if (!old) await cloud.createStack(name, choices);
      await remember(box); // from here on there is something to uninstall
      const done = await cloud.waitStack(name, "CREATE_COMPLETE", (n, of) => say(`${n} of ${of} parts`));
      box.instance = done.out.InstanceId;
      box.volume = done.out.DataVolumeId;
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
      await cloud.putSecret(name, "tailscale", await tailscale.joinKey());
      const out = await cloud.run(box.instance, "join Tailscale", withVars({ ...vars, HOSTNAME_WANTED: name }, read("join-tailnet.sh")), 180);
      const me = JSON.parse(/^RESULT (.*)$/m.exec(out)[1]);
      box.host = me.host;
      await remember(box);
      await tailscale.keepForever(me.node);
      return me.host;
    });
    await step("tools", () => cloud.run(box.instance, "tools", read("install-tools.sh"), 1200).then(() => undefined));
    await step("t3", async () => {
      const any = Object.keys(given).length > 0;
      if (any) await cloud.putSecret(name, "agents", JSON.stringify(given));
      const out = await cloud.run(box.instance, "start T3", withVars({ ...vars, HAS_KEYS: any ? 1 : 0 }, read("start-t3.sh")), 420);
      return out.split("\n").filter((l) => /^(Claude|Codex|GitHub):/.test(l)).join(". ") || undefined;
    });
    await step("guard", () => cloud.run(box.instance, "idle guard", read("install-guard.sh"), 180).then(() => undefined));
    let link;
    await step("pair", async () => { link = await pair(cloud, box); });
    return { ...link, url: "https://" + box.host };
  } catch (e) {
    e.step = at;
    throw e;
  } finally {
    await cloud.dropSecrets(name).catch(() => {}); // the machine deletes what it reads; this is for a run that was cut off
  }
}
