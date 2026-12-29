#!/usr/bin/env node
import { main } from "../src/cli.js";
main(process.argv.slice(2)).catch(async (e) => {
  const { explain } = await import("../src/aws.js");
  console.error("\n" + explain(e));
  process.exit(1);
});
