import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import QRCode from "qrcode";
import { Cloud, sleep } from "./aws.js";
import { pair } from "./install.js";
import { setupServer } from "./server.js";
import * as config from "./config.js";
import { phone, stackName } from "./phone.js";
import { grow } from "./grow.js";
import { latest, notice, update } from "./update.js";

const HELP = `meinstack              set up your workstation, in your browser
meinstack status       is it on?
meinstack start        turn it on
meinstack stop         turn it off once nothing is running
meinstack stop --now   turn it off at once
meinstack pair         a new link for another device
meinstack phone        make the page that starts it from your phone, or give it a new password
meinstack grow         more space for your projects, for example: meinstack grow 200
meinstack update       bring the workstation and phone page up to this version
meinstack uninstall    remove it from AWS; keeps a last copy of your disk unless you add --delete-data

--profile <name>       use this AWS login`;

function openBrowser(url) {
  const [cmd, ...args] = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["explorer", url] : ["xdg-open", url];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

async function setup() {
  const app = setupServer();
  const url = await app.listen();
  console.log(`Setup page: ${url}\n\nIt should open in your browser. Keep this window open until setup is done. Ctrl+C closes it.`);
  openBrowser(url);
  let warned = false;
  process.on("SIGINT", () => {
    if (app.busy() && !warned) { warned = true; console.log("\nSetup is still running. Press Ctrl+C again to stop; running it again carries on."); return; }
    process.exit(0);
  });
}

export async function uninstall(cloud, box, { deleteData, ask, say, forget = config.forget }) {
  const answer = await ask(`This removes the workstation "${box.name}" from AWS${deleteData ? " AND EVERY COPY OF ITS DISK" : ". A last copy of its data disk stays as a snapshot"}.\nType ${box.name} to go ahead: `);
  if (answer.trim() !== box.name) { say("Nothing was removed."); return false; }
  const stack = await cloud.stack(box.name);
  if (stack && box.instance) {
    const { state } = await cloud.machine(box.instance).catch(() => ({ state: "gone" }));
    if (state === "running") {
      say("Leaving Tailscale...");
      await cloud.run(box.instance, "leave Tailscale", "tailscale logout", 60).catch(() => say(`Could not. Remove "${box.name}" at https://login.tailscale.com/admin/machines yourself.`));
      say("Turning the machine off...");
      await cloud.stop(box.instance);
    } else if (state !== "gone") say(`The machine is off, so remove "${box.name}" at https://login.tailscale.com/admin/machines yourself.`);
    if (state !== "gone") await cloud.waitMachine(box.instance, "stopped"); // so the disk is copied whole
  }
  const page = await cloud.stack(stackName(box.name)); // first, because it adds a permission to the machine's role
  if (page) {
    say("Removing the phone page...");
    await cloud.deleteStack(stackName(box.name));
    await cloud.waitStack(page.id, "DELETE_COMPLETE");
  }
  if (stack) {
    say("Removing everything from AWS. This takes a few minutes...");
    await cloud.deleteStack(box.name);
    await cloud.waitStack(stack.id, "DELETE_COMPLETE");
  }
  await cloud.dropSecrets(box.name).catch(() => {});
  if (box.volume) {
    const copies = await cloud.snapshots(box.volume);
    if (deleteData) for (const c of copies) await cloud.deleteSnapshot(c.SnapshotId);
    else if (copies.length) say(`Copies of your data disk kept, at a small monthly cost: ${copies.map((c) => c.SnapshotId).join(", ")}`);
  }
  await forget();
  say("Removed.");
  return true;
}

export async function main(argv) {
  const at = argv.indexOf("--profile");
  const profile = at >= 0 ? argv.splice(at, 2)[1] : null;
  const [cmd, ...flags] = argv;
  const known = { stop: ["--now"], uninstall: ["--delete-data"] }[cmd] || [];
  const want = cmd === "grow" && flags[0] && !flags[0].startsWith("-") ? flags.shift() : undefined;
  const odd = flags.find((f) => !known.includes(f));
  if (cmd === "help" || cmd === "--help" || cmd === "-h") return console.log(HELP);
  if (!cmd || cmd === "setup") return setup();
  if (!["status", "start", "stop", "pair", "phone", "grow", "update", "uninstall"].includes(cmd) || odd) { console.error(`Unknown: ${odd || cmd}\n\n${HELP}`); process.exit(64); }

  const box = await config.load();
  if (!box) throw new Error("No workstation has been set up from this computer. Run `meinstack` to make one.");
  const cloud = new Cloud({ profile: profile || box.profile }, box.region);
  if (cmd === "uninstall") {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { await uninstall(cloud, box, { deleteData: flags.includes("--delete-data"), ask: (q) => rl.question(q), say: console.log }); } finally { rl.close(); }
    return;
  }
  if (!box.instance) throw new Error("The setup did not finish. Run `meinstack` to carry on.");
  const ask = async (q) => {
    if (!process.stdin.isTTY) throw new Error(`${q.split("\n")[0]}\nNothing was changed. Run this again in a terminal to answer.`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return /^y(es)?$/i.test((await rl.question(q)).trim()); } finally { rl.close(); }
  };
  if (cmd === "grow") return void await grow(cloud, box, { want, ask, say: console.log });
  if (cmd === "update") {
    return void await update(cloud, box, { ask, say: console.log, release: await latest() });
  }
  const [{ state, type }, release] = await Promise.all([cloud.machine(box.instance), cmd === "status" ? latest() : null]);
  if (cmd === "status" && box.expires && state === "running") console.log(`Tailscale asks this machine to sign in again on ${box.expires.slice(0, 10)}. Run \`meinstack\` then, or turn key expiry off at https://login.tailscale.com/admin/machines.`);
  if (cmd === "status") {
    const news = notice(box, release);
    return console.log(`${box.name}: ${state}, ${type}, ${box.region}${state === "running" && box.host ? `\nhttps://${box.host}` : ""}${box.phone ? `\nPhone page: ${box.phone}` : ""}${news ? `\n\n${news}` : ""}`);
  }
  if (cmd === "start") {
    if (state !== "running") {
      if (state === "stopping") await cloud.waitMachine(box.instance, "stopped");
      await cloud.start(box.instance);
      console.log("Starting...");
      await cloud.waitMachine(box.instance, "running");
      await sleep(3000);
      await cloud.waitReachable(box.instance);
    }
    return console.log(`On: https://${box.host}`);
  }
  if (state !== "running") throw new Error(`The machine is ${state}.${cmd === "pair" || cmd === "phone" ? " Run `meinstack start` first." : ""}`);
  if (cmd === "stop") {
    if (flags.includes("--now")) { await cloud.stop(box.instance); return console.log("Turning off now."); }
    await cloud.stopWhenIdle(box.instance);
    return console.log("It will turn off as soon as nothing is running. This request lasts an hour.");
  }
  if (cmd === "phone") {
    if (!box.host) throw new Error("The setup did not finish. Run `meinstack` to carry on.");
    console.log("Making the page in your AWS account. This takes a minute or two...");
    const page = await phone(cloud, box);
    await config.save({ ...box, phone: page.url });
    return console.log(`${await QRCode.toString(`${page.url}/#${page.password}`, { type: "terminal", small: true })}\nScan this with your phone to sign it in. On another device, open\n${page.url}\nand use the password ${page.password}\n\nThe password isn't saved here, so keep it. Any old password has stopped working.`);
  }
  const { link } = await pair(cloud, box);
  console.log(`${await QRCode.toString(link, { type: "terminal", small: true })}\n${link}\n\nWorks once, for 15 minutes. Tailscale has to be on that device.`);
}
