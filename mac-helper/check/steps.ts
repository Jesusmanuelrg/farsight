// View steps written back to back must all take effect, in order, and land on the crop the glasses compute for them.
// Usage: bun check/steps.ts   (from mac-helper, after `swift build -c release`). Captures for about 2 s.
import { VIEW, type HelperStatus } from "../../shared/protocol.ts";
import { panned, readView, sameCrop, zoomed, type Crop, type Point } from "../../shared/view.ts";
import { failures, finish, sleep, startHelper, until } from "./harness.ts";

const statuses: HelperStatus[] = [];
const views: { crop: Crop; cursor: Point | null }[] = [];
const helper = startHelper((record) => {
  if (record.type === "status") statuses.push(record.status);
  if (record.type === "video") views.push(readView(new DataView(record.view.buffer, record.view.byteOffset)));
});
if (!(await until(() => statuses.length > 0, 3000, "a status from the helper"))) {
  await helper.stop();
  finish();
}
const start = statuses[0]!;
const PAN = { dx: 0.25, dy: 0.25 };
helper.send({ step: "display.next" }, { step: "zoom.in" }, { step: "zoom.in" }, { pan: PAN }, { step: "zoom.out" });
await sleep(1200);
const end = statuses.at(-1)!;
await helper.stop();

// The other display starts whole, or at the side the first one had, which was whole.
const size = end.displaySize;
const last = views.at(-1);
const cursor = last?.cursor ?? null;
let want: Crop = { x: 0, y: 0, ...size };
for (let i = 0; i < 2; i++) want = zoomed(want, size, cursor, VIEW.step);
want = zoomed(panned(want, size, PAN.dx, PAN.dy), size, cursor, 1 / VIEW.step);
// The helper then keeps the cursor out of the outer 15% of the view (`following` in ViewState.swift), which the glasses do not predict.
if (cursor) {
  const margin = Math.min(want.width, want.height) * 0.15;
  const edge = (at: number, low: number, side: number) => (at < low + margin ? at - margin : at > low + side - margin ? at + margin - side : low);
  want = panned({ ...want, x: edge(cursor.x, want.x, want.width), y: edge(cursor.y, want.y, want.height) }, size, 0, 0);
}
const display = (start.view.display + 1) % start.displayCount;
console.log(`start ${JSON.stringify(start.view)} of ${start.displayCount} displays, after display.next, zoom.in twice, a pan and zoom.out: ${JSON.stringify(end.view)}, crop ${JSON.stringify(last?.crop)}`);
if (start.view.zoom !== "wide" || end.view.display !== display || !last || !sameCrop(last.crop, want)) {
  failures.push(`expected display ${display} and crop ${JSON.stringify(want)}`);
}
finish();
