// View steps written back to back must all take effect, in order, and land on the crop the glasses compute for them.
// Usage: bun check/steps.ts   (from app/mac-helper, after `swift build -c release`). Captures for about 2 s.
import { join } from "node:path";
import { createRecordParser } from "../../bridge/src/parse.ts";
import { VIEW, type HelperStatus } from "../../shared/protocol.ts";
import { readView, sameCrop, zoomed, type Crop, type Point } from "../../shared/view.ts";

const helper = Bun.spawn([join(import.meta.dir, "..", ".build", "release", "mac-helper")], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
const statuses: HelperStatus[] = [];
const views: { crop: Crop; cursor: Point | null }[] = [];
const feed = createRecordParser((record) => {
  if (record.type === "status") statuses.push(record.status);
  if (record.type === "video") views.push(readView(new DataView(record.view.buffer, record.view.byteOffset)));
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

// The other display starts whole, or at the side the first one had, which was whole.
const size = end.displaySize;
const last = views.at(-1);
let want: Crop = { x: 0, y: 0, ...size };
for (let i = 0; i < 2; i++) want = zoomed(want, size, last?.cursor ?? null, VIEW.step);
const display = (start.view.display + 1) % start.displayCount;
console.log(`start ${JSON.stringify(start.view)} of ${start.displayCount} displays, after display.next + zoom.in + zoom.in: ${JSON.stringify(end.view)}, crop ${JSON.stringify(last?.crop)}`);
const ok = start.view.zoom === "wide" && end.view.display === display && last !== undefined && sameCrop(last.crop, want);
console.log(ok ? "PASS" : `FAIL\n  expected display ${display} and crop ${JSON.stringify(want)}`);
process.exit(ok ? 0 : 1);
