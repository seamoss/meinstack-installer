// Sign-ins the owner finishes in their browser. host/ask.py runs them on the machine; this shows them on the page.
import { secretPath } from "./template.js";
import { sleep } from "./aws.js";

const LIB = "/usr/local/lib/meinstack";
export const ASKS = {
  tailscale: { title: "Add the machine to your network", button: "Add to Tailscale", root: true, hosts: ["login.tailscale.com"],
    text: "Sign in with the same Tailscale account as your computer, then press Connect." },
  https: { title: "Turn on secure links", button: "Open Tailscale", root: true, hosts: ["login.tailscale.com"],
    text: "Tailscale asks this once for your whole network. Press Enable, then come back." },
  claude: { title: "Sign in to Claude", button: "Open Claude", hosts: ["claude.ai", "claude.com", "platform.claude.com"],
    text: "Approve it there, then copy the code it shows and paste it here." },
  codex: { title: "Sign in to ChatGPT for Codex", button: "Open ChatGPT", hosts: ["auth.openai.com"],
    text: "Sign in and enter this code. If ChatGPT refuses it, turn on device code sign-in in its security settings." },
  mistral: { title: "Sign in to Mistral", button: "Open Mistral", hosts: ["auth.mistral.ai", "console.mistral.ai", "chat.mistral.ai"],
    text: "Sign in and check it shows this code." },
  github: { title: "Sign in to GitHub", button: "Open GitHub", hosts: ["github.com"],
    text: "Enter this code. Agents will reach every repo you can; use a token instead to limit that." },
};

const folder = (id) => (ASKS[id].root ? "/run/meinstack" : "/run/meinstack-agent");
const unit = (id) => `meinstack-ask-${id}`;

function startScript(id, name) {
  const as = ASKS[id].root ? `--setenv=HOSTNAME_WANTED=${name}` : "--uid=agent --gid=agent --setenv=HOME=/home/agent --setenv=USER=agent --setenv=BROWSER=true " +
    "--setenv=VIBE=$(ls -d /home/agent/.t3/tools/mistral-vibe/*/linux-x86_64/vibe-acp 2>/dev/null | sort -V | tail -1) --working-directory=/home/agent";
  return `install -d -m 700 /run/meinstack; install -d -m 700 -o agent -g agent /run/meinstack-agent
systemctl stop ${unit(id)} 2>/dev/null || true; systemctl reset-failed ${unit(id)} 2>/dev/null || true
rm -f ${folder(id)}/${id}.json ${folder(id)}/${id}.code
systemd-run --quiet --collect --unit=${unit(id)} --setenv=PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin ${as} python3 -I ${LIB}/ask.py ${id} ${folder(id)}\n`;
}

/** Only ever send the owner to the site they expect. */
export function safeLink(id, url) {
  try { const u = new URL(url); return u.protocol === "https:" && !u.username && ASKS[id].hosts.includes(u.host) ? u.href : null; } catch { return null; }
}

/**
 * Runs several sign-ins at once and returns {id: "done" | "skipped"}. `cards` is what the page shows.
 * `actions` is a queue the page adds to: {id, do: "retry" | "skip" | "paste", code}.
 */
export async function askAll({ cloud, box, region, ids, cards, actions, every = 1000 }) {
  const run = (title, script) => cloud.run(box.instance, title, script, 60, every);
  const open = new Map(ids.map((id) => {
    const { title, button, text, root } = ASKS[id];
    const card = { id, title, button, text, state: "starting", skip: !root };
    cards.push(card);
    return [id, card];
  }));
  await run("start sign-ins", ids.map((id) => startScript(id, box.name)).join(""));
  const result = {};
  while (open.size) {
    for (const a of actions.splice(0)) {
      const card = open.get(a.id);
      if (!card) continue;
      if (a.do === "retry") {
        Object.assign(card, { state: "starting", url: null, code: null, paste: false, message: null });
        await run("retry sign-in", startScript(a.id, box.name));
      } else if (a.do === "skip" && card.skip) {
        await run("skip sign-in", `systemctl stop ${unit(a.id)} 2>/dev/null || true`);
        Object.assign(card, { state: "skipped", url: null, code: null, paste: false, message: null });
        result[a.id] = "skipped";
        open.delete(a.id);
      } else if (a.do === "paste") {
        await cloud.putSecret(box.name, "claude-code", a.code); // not in the script: Run Command keeps a history
        await run("sign-in code", `set -euo pipefail; umask 077; f=$(mktemp)
python3 -I ${LIB}/take_secret.py ${region} ${secretPath(box.name)}/claude-code > "$f"; chown agent:agent "$f"; mv "$f" ${folder(a.id)}/${a.id}.code`);
        card.message = "Checking the code...";
      }
    }
    if (!open.size) break;
    const said = await run("look at sign-ins", [...open.keys()].map((id) => `echo "${id} $(cat ${folder(id)}/${id}.json 2>/dev/null)"`).join("\n"));
    for (const line of said.split("\n")) {
      const [, id, json] = /^(\w+) (\{.*\})$/.exec(line) || [];
      const card = open.get(id);
      if (!card) continue;
      const now = JSON.parse(json);
      const checking = card.message === "Checking the code..." && now.state === "waiting";
      Object.assign(card, { state: now.state, url: now.url ? safeLink(id, now.url) : null, code: now.code || null, paste: !!now.paste, message: checking ? card.message : now.message || null });
      if (now.url && !card.url) Object.assign(card, { state: "failed", message: "It gave a link to a site we don't know, so it isn't shown." });
      if (now.state === "done") { result[id] = "done"; open.delete(id); }
    }
    if (open.size && !actions.length) await sleep(every);
  }
  return result;
}
