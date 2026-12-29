// What this computer remembers about a workstation. Never any keys.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = () => process.env.MEINSTACK_HOME || join(homedir(), ".config", "meinstack");
const file = () => join(dir(), "workstation.json");

export async function load() {
  try { return JSON.parse(await readFile(file(), "utf8")); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
export async function save(data) {
  await mkdir(dir(), { recursive: true, mode: 0o700 });
  await writeFile(file() + ".new", JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  await rename(file() + ".new", file());
}
export const forget = () => rm(file(), { force: true });
