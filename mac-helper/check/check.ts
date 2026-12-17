// Runs the helper, drives it over stdin, and checks the record stream.
// Usage: bun check/check.ts   (from app/mac-helper, after `swift build -c release`)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRecordParser } from "../../bridge/src/parse.ts";
import { VIDEO, type HelperStatus, type Zoom } from "../../shared/protocol.ts";
import { readView, type Crop } from "../../shared/view.ts";

const root = join(import.meta.dir, "..");
const out = join(import.meta.dir, "out");
mkdirSync(out, { recursive: true });

type Frame = { at: number; key: boolean; bytes: number; captureMs: number; crop: Crop };
const frames: Frame[] = [];
const statuses: { at: number; status: HelperStatus }[] = [];
const logs: string[] = [];
const chunks: Uint8Array[] = [];
const failures: string[] = [];

const helper = Bun.spawn([join(root, ".build/release/mac-helper")], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
const started = performance.now();
const now = () => performance.now() - started;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const send = (cmd: object) => { helper.stdin.write(JSON.stringify(cmd) + "\n"); helper.stdin.flush(); };

const feed = createRecordParser((record) => {
  if (record.type === "video") {
    const { crop } = readView(new DataView(record.view.buffer, record.view.byteOffset));
    frames.push({ at: now(), key: record.key, bytes: record.accessUnit.length, captureMs: record.captureMs, crop });
    chunks.push(record.accessUnit.slice());
  } else if (record.type === "status") {
    statuses.push({ at: now(), status: record.status });
  } else {
    logs.push(record.text);
  }
});
const reader = (async () => {
  try {
    for await (const chunk of helper.stdout) feed(chunk);
  } catch (error) {
    failures.push(`stdout is not the record format: ${error}`);
  }
})();

// The most bits in any one-second window.
function peakBitsPerSecond(list: Frame[]) {
  let peak = 0;
  let from = 0;
  let sum = 0;
  for (const frame of list) {
    sum += frame.bytes;
    while (frame.at - list[from]!.at > 1000) sum -= list[from++]!.bytes;
    peak = Math.max(peak, sum * 8);
  }
  return peak;
}

async function waitFor(what: string, ok: () => boolean, ms: number) {
  const until = now() + ms;
  while (!ok()) {
    if (now() > until) { failures.push(`timed out waiting for ${what}`); return false; }
    await sleep(5);
  }
  return true;
}

await waitFor("first status", () => statuses.length > 0, 3000);
await waitFor("first frame", () => frames.length > 0, 5000);
if (frames[0]?.key === false) failures.push("first frame is not a key frame");
const first = statuses.at(-1)!.status;
// Optional argument: the display to take the snapshots on. Default is the one the helper starts on.
const home = process.argv[2] === undefined ? first.view.display : Number(process.argv[2]);
const other = (home + 1) % first.displayCount;
if (home !== first.view.display) send({ view: { display: home, zoom: "wide" } });

// One snapshot per zoom: the last frame before the next view change.
// A zoom is the same capture cut another way, so it must come without a key frame. Another display is another capture.
const SIDES: Record<Zoom, number> = { wide: Infinity, normal: 600, close: 300 };
const snapshots: { zoom: Zoom; display: number; frame: number }[] = [];
async function showView(display: number, zoom: Zoom, holdMs: number) {
  const framesBefore = frames.length, statusBefore = statuses.length;
  const sameDisplay = statuses.at(-1)!.status.view.display === display;
  const sentAt = now();
  send({ view: { display, zoom } });
  await waitFor(`status for ${zoom}`, () => statuses.length > statusBefore, 1000);
  const got = statuses.at(-1)!.status;
  if (got.view.display !== display || got.view.zoom !== zoom) failures.push(`status says ${JSON.stringify(got.view)} after asking for ${display}/${zoom}`);
  const side = Math.min(SIDES[zoom], Math.max(got.displaySize.width, got.displaySize.height));
  const shows = (f: Frame) => Math.max(f.crop.width, f.crop.height) === side && (sameDisplay || f.key);
  const arrived = await waitFor(`a frame of ${zoom}`, () => frames.slice(framesBefore).some(shows), 2000);
  const index = framesBefore + frames.slice(framesBefore).findIndex(shows);
  if (arrived) console.log(`view ${display}/${zoom}: ${frames[index]!.key ? "key" : "delta"} frame of ${frames[index]!.bytes} bytes after ${(frames[index]!.at - sentAt).toFixed(0)} ms, crop ${JSON.stringify(frames[index]!.crop)}`);
  if (arrived && sameDisplay && frames.slice(framesBefore, index + 1).some((f) => f.key)) failures.push(`the zoom to ${zoom} came with a key frame`);
  await sleep(holdMs);
  snapshots.push({ zoom, display, frame: frames.length - 1 });
}

await sleep(1500);
snapshots.push({ zoom: "wide", display: home, frame: frames.length - 1 });
await showView(home, "normal", 1500);
await showView(home, "close", 1500);
if (first.displayCount > 1) {
  await showView(other, "wide", 1500);
  snapshots.pop(); // the display switch is exercised, the wide snapshot above is enough
}
await showView(home, "wide", 300);
snapshots.pop();

// No key frame may appear on its own.
const quietFrom = frames.length;
await sleep(10_000);
const quiet = frames.slice(quietFrom);
const strayKeys = quiet.filter((f) => f.key).length;
const quietPeak = peakBitsPerSecond(quiet);
console.log(`10 s without requests: ${quiet.length} frames, ${strayKeys} key frames, peak 1 s window ${(quietPeak / 1000).toFixed(1)} kbps`);
if (strayKeys) failures.push(`${strayKeys} key frames appeared without a request`);

// A key frame request while the screen is still must be answered from the kept frame.
for (let i = 0; i < 3; i++) {
  const stillFor = 300;
  const stillUntil = now() + 8000;
  while (now() < stillUntil && now() - frames.at(-1)!.at <= stillFor) await sleep(5);
  const still = now() - frames.at(-1)!.at > stillFor;
  const before = frames.length;
  const sentAt = now();
  send({ keyframe: true });
  await waitFor("requested key frame", () => frames.slice(before).some((f) => f.key), 1000);
  const idx = frames.slice(before).findIndex((f) => f.key);
  const latency = idx < 0 ? Infinity : frames[before + idx]!.at - sentAt;
  console.log(`keyframe request ${i + 1}: key frame after ${latency.toFixed(1)} ms (${still ? `screen still for ${stillFor} ms before` : "screen was not still"}, ${idx} frames ahead of it)`);
  if (latency > 200) failures.push(`key frame took ${latency.toFixed(0)} ms`);
  await sleep(400);
}

const endedAt = now();
helper.stdin.end();
const exitCode = await Promise.race([helper.exited, sleep(3000).then(() => "timeout")]);
if (exitCode !== 0) { failures.push(`helper exit after stdin close: ${exitCode}`); helper.kill(); }
await reader;

const h264 = join(out, "capture.h264");
writeFileSync(h264, Buffer.concat(chunks));

const run = (cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, stdout: p.stdout.toString().trim(), stderr: p.stderr.toString().trim() };
};
const probe = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,profile,level,width,height,pix_fmt,has_b_frames", "-of", "default=nw=1", h264]);
console.log("ffprobe:", probe.stdout.replaceAll("\n", " "));
if (!probe.stdout.includes("codec_name=h264") || !probe.stdout.includes(`width=${VIDEO.width}`) || !probe.stdout.includes(`height=${VIDEO.height}`)) failures.push("ffprobe does not see 600x600 H.264");
// Without these fields a decoder may hold a full picture buffer of frames before it shows the first.
const headers = run(["ffmpeg", "-v", "trace", "-i", h264, "-c", "copy", "-bsf:v", "trace_headers", "-frames:v", "1", "-f", "null", "-"]).stderr;
const field = (name: string) => headers.match(new RegExp(`${name}\\s+\\S+ = (\\d+)`))?.[1];
console.log(`output delay: max_num_reorder_frames ${field("max_num_reorder_frames")}, max_dec_frame_buffering ${field("max_dec_frame_buffering")}`);
if (field("max_num_reorder_frames") !== "0" || field("max_dec_frame_buffering") !== "1") failures.push("the stream does not tell the decoder to show each frame at once");
const decode = run(["ffmpeg", "-v", "error", "-i", h264, "-f", "null", "-"]);
const counted = run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", h264]);
console.log(`ffmpeg decode: exit ${decode.code}, ${decode.stderr ? decode.stderr.split("\n").length : 0} error lines, ${counted.stdout} frames decoded`);
if (decode.code !== 0 || decode.stderr) failures.push(`ffmpeg decode errors: ${decode.stderr.slice(0, 300)}`);
if (Number(counted.stdout) !== frames.length) failures.push(`decoder saw ${counted.stdout} frames, stream had ${frames.length}`);

for (const s of snapshots) {
  const png = join(out, `${s.zoom}.png`);
  const r = run(["ffmpeg", "-v", "error", "-y", "-i", h264, "-vf", `select=eq(n\\,${s.frame})`, "-frames:v", "1", "-update", "1", png]);
  if (r.code !== 0 || r.stderr) failures.push(`png for ${s.zoom}: ${r.stderr}`);
  console.log(`png ${s.zoom} (display ${s.display}, frame ${s.frame}): ${png}`);
}

const seconds = (endedAt - frames[0]!.at) / 1000;
const bytes = frames.reduce((n, f) => n + f.bytes, 0);
const peak = peakBitsPerSecond(frames);
const keys = frames.filter((f) => f.key);
console.log(`frames: ${frames.length}, key frames: ${keys.length}, largest key frame: ${Math.max(...keys.map((f) => f.bytes))} bytes`);
console.log(`average bitrate: ${((bytes * 8) / seconds / 1000).toFixed(1)} kbps over ${seconds.toFixed(1)} s, peak 1 s window: ${(peak / 1000).toFixed(1)} kbps (target ${VIDEO.bitrate / 1000})`);
const perSecond: number[] = [];
for (const f of frames) { const i = Math.floor(f.at / 1000); perSecond[i] = (perSecond[i] ?? 0) + f.bytes * 8 / 1000; }
console.log(`kbps per second: ${Array.from(perSecond, (v) => (v ?? 0).toFixed(0)).join(" ")}`);
console.log(`captureMs lag at arrival, last frame: ${(Date.now() - (now() - frames.at(-1)!.at) - frames.at(-1)!.captureMs).toFixed(1)} ms`);
console.log("status records:");
for (const s of statuses) console.log(`  ${(s.at / 1000).toFixed(2)} s ${JSON.stringify(s.status)}`);
console.log("log records:", logs.length ? logs : "none");
console.log(`h264: ${h264}`);
console.log(failures.length ? `FAIL\n  ${failures.join("\n  ")}` : "PASS");
process.exit(failures.length ? 1 : 0);
