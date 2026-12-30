import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const docs = fileURLToPath(new URL("../docs/", import.meta.url));
const pages = Object.fromEntries(readdirSync(docs).filter((f) => f.endsWith(".html")).map((f) => [f, readFileSync(docs + f, "utf8")]));

test("every link in the docs leads somewhere", () => {
  for (const [name, html] of Object.entries(pages)) {
    for (const [, to] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      if (/^https:/.test(to)) continue;
      const [file, id] = to.replace(/^\.\//, "index.html").split("#");
      assert.ok(!file || existsSync(docs + file), `${name}: ${to}`);
      if (id) assert.ok(pages[file || name].includes(`id="${id}"`), `${name}: ${to}`);
    }
  }
});

test("the docs name only commands that exist, and all of them", () => {
  const cli = readFileSync(new URL("../src/cli.js", import.meta.url), "utf8");
  const real = new Set([...cli.matchAll(/^(?:const HELP = `)?meinstack ([a-z]+(?: --[a-z-]+)?) {2,}/gm)].map((m) => m[1]).concat("uninstall --delete-data", "grow 200"));
  const named = new Set(Object.values(pages).flatMap((h) => [...h.matchAll(/<code>meinstack ([^<]+)<\/code>/g)].map((m) => m[1])));
  assert.deepEqual([...named].sort(), [...real].sort());
});
