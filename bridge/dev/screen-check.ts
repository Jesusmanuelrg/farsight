// Measures the live screen on this Mac. Starts a bridge with the real helper on a spare port, watches it as the
// glasses would, and reports the frame rate, the frame sizes, how old a frame is when it reaches a client,
// and how long a zoom or a pan takes to show. Captures for about 30 s and plays a moving picture for 8 of them.
// Usage: bun bridge/dev/screen-check.ts [name]   The numbers are also written to mac-helper/check/out/screen-<name>.json
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FRAME_HEADER_BYTES, FRAME_KEY, VIDEO, type ClientMsg, type HelperStatus } from "../../shared/protocol.ts";
import { startBridge } from "../src/bridge.ts";

const name = process.argv[2] ?? "run";
const root = join(import.meta.dir, "..", "..");
const key = "screen-check";
const MOTION_S = 6;
const STILL_MS = 300;

type Frame = { at: number; key: boolean; bytes: number; ageMs: number };
const frames: Frame[] = [];
const statuses: HelperStatus[] = [];
const failures: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wallClock = () => performance.timeOrigin + performance.now();

const logs: string[] = [];
const bridge = startBridge({
  port: 0,
  helper: process.env.HELPER ?? join(root, "mac-helper", ".build", "release", "mac-helper"),
  accessKey: key,
  log: (line) => logs.push(line),
});
const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws?k=${key}`);
ws.binaryType = "arraybuffer";
const send = (msg: ClientMsg) => ws.send(JSON.stringify(msg));
ws.onopen = () => send({ t: "hello", h264: true });
ws.onmessage = (event) => {
  if (typeof event.data === "string") {
    const msg = JSON.parse(event.data);
    if (msg.t === "status") statuses.push(msg);
    return;
  }
  const view = new DataView(event.data);
  const at = wallClock();
  frames.push({
    at,
    key: view.getUint8(0) === FRAME_KEY,
    bytes: event.data.byteLength - FRAME_HEADER_BYTES,
    ageMs: at - view.getFloat64(1, true),
  });
};

async function until(what: string, ok: () => boolean, ms: number) {
  const deadline = performance.now() + ms;
  while (!ok()) {
    if (performance.now() > deadline) {
      failures.push(`timed out waiting for ${what}`);
      return false;
    }
    await sleep(2);
  }
  return true;
}

function spread(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? NaN;
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? NaN };
}
const show = (s: ReturnType<typeof spread>, unit: string, digits = 0) =>
  `p50 ${s.p50.toFixed(digits)} p95 ${s.p95.toFixed(digits)} max ${s.max.toFixed(digits)} ${unit} (n ${s.n})`;

await until("the first status", () => statuses.length > 0, 5000);
await until("the first frame", () => frames.length > 0, 5000);
if (frames[0] && !frames[0].key) failures.push("the first frame is not a key frame");
const firstKeyBytes = frames[0]?.bytes ?? 0;

// A moving picture on the main display, where the helper starts.
const motion = Bun.spawn(
  ["ffplay", "-loglevel", "quiet", "-f", "lavfi", "-i", "testsrc2=size=480x360:rate=30", "-noborder", "-alwaysontop", "-left", "60", "-top", "60"],
  { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
);
await sleep(2000);
const movingFrom = frames.length;
const movingStarted = performance.now();
await sleep(MOTION_S * 1000);
const moving = frames.slice(movingFrom);
const movingSeconds = (performance.now() - movingStarted) / 1000;
motion.kill();
await motion.exited;

const fps = moving.length / movingSeconds;
const kbps = (moving.reduce((n, f) => n + f.bytes, 0) * 8) / movingSeconds / 1000;
const age = spread(moving.map((f) => f.ageMs));
const deltaBytes = spread(moving.filter((f) => !f.key).map((f) => f.bytes));
console.log(`moving picture, ${movingSeconds.toFixed(1)} s at the widest zoom: ${fps.toFixed(1)} fps, ${kbps.toFixed(0)} kbps (target ${VIDEO.bitrate / 1000})`);
console.log(`  capture to client on this Mac: ${show(age, "ms", 1)}`);
console.log(`  delta frames: ${show(deltaBytes, "bytes")}, first key frame ${firstKeyBytes} bytes`);
if (fps < 25) failures.push(`${fps.toFixed(1)} fps with a moving picture`);

// A change of view on a still screen: the time from the message to the first frame of the new view.
// A zoom is answered with a key frame. A pan is not, so its frame is the first one after it, on a screen that was still.
type Trial = { what: string; ms: number; still: boolean; key: boolean; bytes: number };
const trials: Trial[] = [];
async function change(what: string, msg: ClientMsg, shows: (frame: Frame) => boolean) {
  const stillBy = performance.now() + 6000;
  while (performance.now() < stillBy && wallClock() - frames.at(-1)!.at <= STILL_MS) await sleep(5);
  const still = wallClock() - frames.at(-1)!.at > STILL_MS;
  const from = frames.length;
  const sentAt = wallClock();
  send(msg);
  if (!(await until(`a frame after ${what}`, () => frames.slice(from).some(shows), 3000))) return;
  const frame = frames.slice(from).find(shows)!;
  trials.push({ what, ms: frame.at - sentAt, still, key: frame.key, bytes: frame.bytes });
  await sleep(250);
}
const isKey = (frame: Frame) => frame.key;
const any = () => true;
await change("zoom", { t: "cmd", name: "zoom.in" }, isKey);
for (const dx of [0.2, -0.2, 0.2, -0.2, 0.2, -0.2]) await change("pan", { t: "pan", dx, dy: 0 }, any);
await change("zoom", { t: "cmd", name: "zoom.in" }, isKey);
for (const dy of [0.2, -0.2, 0.2, -0.2]) await change("pan", { t: "pan", dx: 0, dy }, any);
await change("zoom", { t: "cmd", name: "zoom.out" }, isKey);
await change("zoom", { t: "cmd", name: "zoom.out" }, isKey);

const summary: Record<string, unknown> = { name, fps, kbps, ageMs: age, deltaBytes, firstKeyBytes };
for (const what of ["zoom", "pan"]) {
  const mine = trials.filter((t) => t.what === what);
  const ms = spread(mine.filter((t) => t.still).map((t) => t.ms));
  const keys = mine.filter((t) => t.key);
  console.log(`${what} to its first frame, still screen: ${show(ms, "ms")}. ${keys.length} of ${mine.length} came as a key frame${keys.length ? `, ${show(spread(keys.map((t) => t.bytes)), "bytes")}` : ""}`);
  const moved = mine.filter((t) => !t.still).length;
  if (moved) console.log(`  ${moved} more ${what} trials left out: the screen was not still`);
  summary[what] = { ms, keyFrames: keys.length, of: mine.length, keyBytes: spread(keys.map((t) => t.bytes)) };
}

ws.close();
await bridge.stop();
const helperLogs = logs.filter((line) => line.startsWith("helper: ") || line.includes("slow"));
if (helperLogs.length) console.log(`bridge log:\n  ${helperLogs.join("\n  ")}`);
const out = join(root, "mac-helper", "check", "out");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, `screen-${name}.json`), JSON.stringify({ ...summary, trials }, null, 2));
console.log(failures.length ? `FAIL\n  ${failures.join("\n  ")}` : "PASS");
process.exit(failures.length ? 1 : 0);
