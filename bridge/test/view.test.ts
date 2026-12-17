import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { VIDEO, VIEW } from "../../shared/protocol.ts";
import { fit, panned, placed, zoomed, type Crop } from "../../shared/view.ts";
import { startBridge } from "../src/bridge.ts";
import { KEY, TestClient } from "./client.ts";

const display = { width: 1512, height: 982 };
const whole: Crop = { x: 0, y: 0, ...display };

test("zooming in from the whole display narrows the long edge first, then both, down to the smallest side", () => {
  const one = zoomed(whole, display, null, VIEW.step);
  expect(one).toEqual({ x: 222, y: 0, width: 1070, height: 982 });
  let crop = one;
  for (let i = 0; i < 20; i++) crop = zoomed(crop, display, null, VIEW.step);
  expect(crop).toEqual({ x: 686, y: 420, width: VIEW.minSide, height: VIEW.minSide });
});

test("zooming out ends at the whole display", () => {
  let crop: Crop = { x: 1300, y: 800, width: 150, height: 150 };
  for (let i = 0; i < 20; i++) crop = zoomed(crop, display, null, 1 / VIEW.step);
  expect(crop).toEqual(whole);
});

test("a zoom keeps the point under the cursor where it is in the picture", () => {
  const crop = { x: 400, y: 200, width: 600, height: 600 };
  const cursor = { x: 550, y: 650 }; // a quarter across, three quarters down
  const closer = zoomed(crop, display, cursor, 2);
  expect(closer).toEqual({ x: 476, y: 426, width: 300, height: 300 });
  expect((cursor.x - closer.x) / closer.width).toBeCloseTo(0.25, 1);
  expect((cursor.y - closer.y) / closer.height).toBeCloseTo(0.75, 1);
  // A cursor outside the crop is not what the wearer looks at.
  expect(zoomed(crop, display, { x: 10, y: 10 }, 2)).toEqual({ x: 550, y: 350, width: 300, height: 300 });
});

test("a pan moves the crop by a fraction of itself and stops at the display's edges", () => {
  const crop = { x: 400, y: 200, width: 600, height: 600 };
  expect(panned(crop, display, 0.5, -0.1)).toEqual({ x: 700, y: 140, width: 600, height: 600 });
  expect(panned(crop, display, 1, 1)).toEqual({ x: 912, y: 382, width: 600, height: 600 });
  expect(panned(crop, display, -1, -1)).toEqual({ x: 0, y: 0, width: 600, height: 600 });
  expect(panned(whole, display, 0.3, 0.3)).toEqual(whole);
});

test("a crop fills the picture or is letterboxed on even pixels", () => {
  expect(fit({ width: 300, height: 300 })).toEqual({ x: 0, y: 0, width: VIDEO.width, height: VIDEO.height });
  expect(fit(display)).toEqual({ x: 0, y: 104, width: 600, height: 390 });
});

test("the picture of one crop is placed where that crop lies in the wanted view", () => {
  const shown = { x: 400, y: 200, width: 600, height: 600 };
  expect(placed(shown, shown)).toEqual({ x: 0, y: 0, width: 600, height: 600 });
  // The view moved a third of itself to the right: the picture slides a third to the left.
  expect(placed(shown, { ...shown, x: 600 })).toEqual({ x: -200, y: 0, width: 600, height: 600 });
  // Twice as close around the center: the picture doubles and its center stays.
  expect(placed(shown, { x: 550, y: 350, width: 300, height: 300 })).toEqual({ x: -300, y: -300, width: 1200, height: 1200 });
});

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

test("each frame says which crop it shows, and a pan and a zoom reach the helper", async () => {
  const logs: string[] = [];
  const bridge = startBridge({ port: 0, helper: join(import.meta.dir, "..", "dev", "fake-helper.ts"), accessKey: KEY, log: (line) => logs.push(line) });
  cleanup.push(() => bridge.stop());
  const client = await TestClient.connect(bridge.port);
  cleanup.push(() => client.close());
  client.send({ t: "hello", h264: true });
  expect((await client.next("status")).displaySize).toEqual({ width: 1200, height: 800 });
  const first = await client.next("frame");
  expect(first.crop).toEqual({ x: 300, y: 100, width: 600, height: 600 });
  expect(first.cursor).toEqual({ x: 600, y: 400 });

  client.send({ t: "pan", dx: 0.5, dy: 0 });
  client.send({ t: "zoom", by: 1000 });
  client.sendRaw('{"t":"zoom","by":-2}');
  const moved = await client.through((msg) => msg.t === "frame" && msg.crop.x === 600);
  expect(moved.at(-1)).toMatchObject({ crop: { x: 600, y: 100, width: 600, height: 600 } });
  expect(logs).toContain(`helper: zoom ${VIEW.maxZoomBy}`);
  expect(logs.filter((line) => line.startsWith("helper: zoom"))).toHaveLength(1);
});

test("the helper is told the bitrate the bridge was started with, again after a restart", async () => {
  const logs: string[] = [];
  const bridge = startBridge({ port: 0, helper: join(import.meta.dir, "..", "dev", "fake-helper.ts"), accessKey: KEY, bitrate: 1_500_000, log: (line) => logs.push(line) });
  cleanup.push(() => bridge.stop());
  const client = await TestClient.connect(bridge.port);
  cleanup.push(() => client.close());
  client.send({ t: "hello", h264: true });
  await client.next("frame");
  process.kill(bridge.helperPid()!, "SIGKILL");
  await client.next("notice");
  await client.next("frame", 10_000);
  expect(logs.filter((line) => line === "helper: bitrate 1500000")).toHaveLength(2);
});

test("the page gets the view arithmetic as a module that imports its neighbour by the name the bridge serves", async () => {
  const bridge = startBridge({ port: 0, helper: "/nonexistent", accessKey: KEY, log: () => {} });
  cleanup.push(() => bridge.stop());
  const js = await (await fetch(`http://localhost:${bridge.port}/view.js`)).text();
  expect(js).toContain('from "./protocol.js"');
  expect(js).not.toContain("export type");
});
