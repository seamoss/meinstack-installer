// Numbered releases, and bringing a machine that is already set up to this version. It never touches the machine's own AWS stack.
import { readFileSync } from "node:fs";
import { filesScript, hostScript, LIB } from "./install.js";
import { refreshPhone } from "./phone.js";
import * as config from "./config.js";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const REPO = "seamoss/meinstack-installer";
export const getIt = (version) => `npm install -g github:${REPO}#v${version}`;

/** Is version a newer than b? No version is older than any. */
export function newer(a, b) {
  if (!a || !b) return !!a;
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  const i = x.findIndex((n, j) => n !== y[j]);
  return i >= 0 && x[i] > y[i];
}

const plain = (text, most) => String(text ?? "").replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, most); // safe to print in a terminal

/** The latest release, as {version, note}, or null if GitHub cannot say. Sends nothing about this computer or its machine. */
export async function latest(get = fetch) {
  try {
    const r = await get(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: "application/vnd.github+json", "user-agent": "meinstack" }, signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const { tag_name, body } = await r.json();
    const version = /^v(\d+\.\d+\.\d+)$/.exec(tag_name)?.[1];
    return version ? { version, note: plain(String(body ?? "").trim().split("\n")[0], 160) } : null;
  } catch { return null; }
}

/** What `meinstack status` adds, or null when there is nothing to do. */
export function notice(box, release, mine = VERSION) {
  if (release && newer(release.version, mine)) return `Version ${release.version} is available${release.note ? `: ${release.note}` : "."}\nGet it with \`${getIt(release.version)}\`, then run \`meinstack update\`.`;
  if (newer(mine, box.version)) return `The workstation is on ${box.version ? `version ${box.version}` : "an older version"} and this is ${mine}. Run \`meinstack update\` to bring it up to date.`;
  return null;
}

/** What the guard last saw running, in words, or null for nothing. Anything unreadable counts as running. */
export function working(text, now = Date.now()) {
  try {
    const s = JSON.parse(text);
    if (!(Math.abs(now - Date.parse(s.checked_at)) < 300_000)) return "it can't say what is running";
    const on = Object.entries(s.holding).filter(([k]) => k !== "keep_warm"); // a wish to stay on, not work
    return on.length ? on.map(([k, [, detail]]) => plain(`${k} (${detail})`, 100)).join(", ") : null;
  } catch { return "it can't say what is running"; }
}

/** Swaps the scripts under the lock the guard and the updater respect. If the new ones do not work, the old ones go back. */
export const updateScript = () => `set -euo pipefail
exec 9> /run/agent-guard/update.lock
flock -w 60 9 || { echo "The workstation is installing its own updates. Try again in a few minutes." >&2; exit 1; }
[ ! -e /run/agent-guard/draining ] || { echo "The workstation is turning itself off. Start it, then try again." >&2; exit 1; }
old=$(mktemp -d)
cp -a ${LIB}/. "$old/"
finish() {
  code=$?
  if [ "$code" != 0 ]; then
    for f in "$old"/*; do [ -f "$f" ] && cp -a "$f" "${LIB}/.back" && mv -f "${LIB}/.back" "${LIB}/\${f##*/}"; done
    install -m 755 ${LIB}/ws-lease /usr/local/bin/ws-lease
    echo "The old scripts are back in place." >&2
  fi
  rm -rf "$old"
  exit "$code"
}
trap finish EXIT
(
${filesScript()})
(
${hostScript("install-guard.sh")})
`;

/** ask(question) gives true or false. */
export async function update(cloud, box, { ask, say, release, remember = config.save, mine = VERSION }) {
  if (release && newer(release.version, mine)) throw new Error(`Version ${release.version} is out and this is ${mine}. Get it first, then run \`meinstack update\` again:\n${getIt(release.version)}`);
  if (newer(box.version, mine)) throw new Error(`The workstation is on version ${box.version}, which is newer than this one (${mine}). Get the same version here first:\n${getIt(box.version)}`);
  if (box.version === mine) { say(`Already on version ${mine}.`); return false; }
  const { state } = await cloud.machine(box.instance);
  if (state !== "running") throw new Error(`The machine is ${state}. Run \`meinstack start\` first.`);
  const work = working(await cloud.run(box.instance, "what is running", "cat /run/agent-guard/status.json || true", 30));
  if (work && !(await ask(`The workstation is busy: ${work}.\nThe update doesn't stop any of it, but waiting is safer. Update now? [y/N] `))) { say("Nothing was changed."); return false; }
  say("Updating the workstation...");
  await cloud.run(box.instance, "update", updateScript(), 300);
  if (await refreshPhone(cloud, box, () => say("Updating the phone page..."))) say("The phone page keeps its password.");
  await remember({ ...box, version: mine });
  say(`Now on version ${mine}. Your projects and sign-ins are as they were.`);
  return true;
}
