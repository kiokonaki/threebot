#!/usr/bin/env node
if (!process.features?.typescript) {
  process.stderr.write(`threebot: needs Node.js 22.18 or newer, which runs TypeScript directly; this is ${process.version}.\n`);
  process.exit(1);
}
await import("./cli.mts");
