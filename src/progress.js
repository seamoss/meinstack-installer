// How far along a setup is, from 0 to 1. Each step counts for the seconds it roughly takes, so the bar moves evenly.
const USUAL = { stack: 150, boot: 120, join: 30, tools: 180, t3: 45, guard: 15, bedrock: 40, signin: 60, phone: 90, pair: 5 };
const THEIRS = ["join", "signin"]; // these wait for the owner, so time passing says nothing

/** A running step fills towards its end but never reaches it, so a slow one still moves and never claims to be done. */
export function progress(steps, now = Date.now()) {
  let all = 0, got = 0;
  for (const { id, state, started } of steps) {
    if (state === "skip") continue;
    const usual = USUAL[id] || 30;
    all += usual;
    if (state === "done") got += usual;
    else if (state === "run" && started && !THEIRS.includes(id)) got += usual * 0.95 * (1 - Math.exp(-Math.max(0, now - started) / 1000 / usual));
  }
  return all ? got / all : 0;
}
