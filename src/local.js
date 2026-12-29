// What this computer can tell us about Tailscale, so the page can say what is missing. Reads only.
import { execFile } from "node:child_process";

const PLACES = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"];
const ask = (program) => new Promise((ok) => execFile(program, ["status", "--json"], { timeout: 5000, maxBuffer: 20e6, env: { ...process.env, TAILSCALE_BE_CLI: "1" } },
  (e, out) => { try { ok(JSON.parse(out)); } catch { ok(e?.code === "ENOENT" ? null : {}); } }));

export function describe(s) {
  if (!s) return { installed: false, on: false };
  const on = s.BackendState === "Running";
  return { installed: true, on, who: (on && s.User?.[s.Self?.UserID]?.LoginName) || null };
}

export async function localTailscale(run = ask) {
  let found = null;
  for (const p of PLACES) { const s = await run(p); if (s) { found = s; if (s.BackendState) break; } }
  return describe(found);
}

/** Can this computer open the machine's T3? */
export async function reaches(host, fetcher = fetch) {
  try { return (await fetcher(`https://${host}/.well-known/t3/environment`, { signal: AbortSignal.timeout(5000) })).ok; } catch { return false; }
}
