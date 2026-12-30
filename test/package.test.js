import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("people who install it get every file it needs", () => {
  const [{ files }] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const packed = new Set(files.map((f) => f.path));
  const needed = execFileSync("git", ["ls-files", "bin", "src", "host", "phone", "ui"], { cwd: root, encoding: "utf8" }).trim().split("\n").filter((f) => !/^host\/test_/.test(f));
  assert.ok(needed.includes("phone/index.cjs"));
  assert.deepEqual(needed.filter((f) => !packed.has(f)), []);
});
