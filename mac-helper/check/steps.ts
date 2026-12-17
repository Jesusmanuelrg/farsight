// Two view steps written back to back must both take effect, in order.
// Usage: bun check/steps.ts   (from app/mac-helper, after `swift build -c release`). Captures for about 2 s.
import { join } from "node:path";
import { createRecordParser } from "../../bridge/src/parse.ts";
import type { HelperStatus } from "../../shared/protocol.ts";

const helper = Bun.spawn([join(import.meta.dir, "..", ".build", "release", "mac-helper")], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
const statuses: HelperStatus[] = [];
const feed = createRecordParser((record) => {
  if (record.type === "status") statuses.push(record.status);
});
(async () => {
  for await (const chunk of helper.stdout) feed(chunk);
})();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 300 && !statuses.length; i++) await sleep(10);
if (!statuses.length) { helper.kill("SIGKILL"); console.log("FAIL\n  no status from the helper"); process.exit(1); }
const start = statuses[0]!;
helper.stdin.write('{"step":"display.next"}\n{"step":"zoom.in"}\n{"step":"zoom.in"}\n');
helper.stdin.flush();
await sleep(1200);
const end = statuses.at(-1)!;
helper.stdin.end();
if ((await Promise.race([helper.exited, sleep(3000)])) === undefined) helper.kill("SIGKILL");

const want = { display: (start.view.display + 1) % start.displayCount, zoom: "close" };
console.log(`start ${JSON.stringify(start.view)} of ${start.displayCount} displays, after display.next + zoom.in + zoom.in: ${JSON.stringify(end.view)}`);
const ok = start.view.zoom === "wide" && end.view.display === want.display && end.view.zoom === want.zoom;
console.log(ok ? "PASS" : `FAIL\n  expected ${JSON.stringify(want)}`);
process.exit(ok ? 0 : 1);
