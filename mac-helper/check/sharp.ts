// How readable is text right after the view lands on it, and how fast does it clear once the screen is still?
// Shows a page of text, moves the view away and back onto it, and compares the picture the stream carries
// with a reference of the same view after two seconds at 5 Mbps.
// Usage: bun check/sharp.ts [name] [bits per second]   (after `swift build -c release`). Captures for about 10 s.
// Pictures go to check/out/sharp-<name>-*.png
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRecordParser } from "../../bridge/src/parse.ts";
import { VIDEO } from "../../shared/protocol.ts";
import { readView, sameCrop, type Crop } from "../../shared/view.ts";

const name = process.argv[2] ?? "run";
const bitrate = Number(process.argv[3] ?? VIDEO.bitrate);
const STILL_MS = 4000;
const out = join(import.meta.dir, "out");
mkdirSync(out, { recursive: true });
const failures: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = (cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
};

// A page of 11 point text, 700 points square, at the top left of the main display. The view goes inside it.
const PAGE = { left: 60, top: 60, side: 700 };
const TARGET: Crop = { x: 110, y: 110, width: 600, height: 600 };
const READABLE_DB = 28;
const page = Bun.spawn(["swift", join(import.meta.dir, "page.swift"), String(PAGE.left), String(PAGE.top), String(PAGE.side)], {
  stdin: "ignore",
  stdout: "pipe",
  stderr: "ignore",
});
// The script is compiled first, which takes a few seconds.
const { value: ready } = await page.stdout.getReader().read();
if (!ready) {
  console.log("FAIL\n  the page of text did not open");
  process.exit(1);
}

type Frame = { at: number; key: boolean; bytes: number; crop: Crop };
const frames: Frame[] = [];
const chunks: Uint8Array[] = [];
const helper = Bun.spawn([process.env.HELPER ?? join(import.meta.dir, "..", ".build", "release", "mac-helper")], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const send = (cmd: object) => { helper.stdin.write(JSON.stringify(cmd) + "\n"); helper.stdin.flush(); };
const feed = createRecordParser((record) => {
  if (record.type !== "video") return;
  frames.push({ at: performance.now(), key: record.key, bytes: record.accessUnit.length, ...readView(new DataView(record.view.buffer, record.view.byteOffset)) });
  chunks.push(record.accessUnit.slice());
});
const reader = (async () => { for await (const chunk of helper.stdout) feed(chunk); })();
async function until(what: string, ok: () => boolean, ms: number) {
  const deadline = performance.now() + ms;
  while (!ok() && performance.now() < deadline) await sleep(5);
  if (!ok()) failures.push(`timed out waiting for ${what}`);
  return ok();
}

await until("the first frame", () => frames.length > 0, 5000);
send({ bitrate });
// Onto the text: the right side first, then pans, since a zoom goes to the cursor, wherever that is.
send({ zoom: Math.max(frames.at(-1)!.crop.width, frames.at(-1)!.crop.height) / TARGET.width });
for (let i = 0; i < 6; i++) {
  await sleep(150);
  const { crop } = frames.at(-1)!;
  if (sameCrop(crop, TARGET)) break;
  send({ pan: { dx: (TARGET.x - crop.x) / crop.width, dy: (TARGET.y - crop.y) / crop.height } });
}
await until("the view on the text", () => sameCrop(frames.at(-1)!.crop, TARGET), 1000);

// Away to the wallpaper beside the page, then back: the whole picture changes in one frame.
send({ pan: { dx: 1, dy: 0 } });
await sleep(1200);
send({ pan: { dx: -1, dy: 0 } });
const leftAt = frames.length;
await until("the view back on the text", () => frames.slice(leftAt).some((f) => sameCrop(f.crop, TARGET)), 1000);
const first = leftAt + frames.slice(leftAt).findIndex((f) => sameCrop(f.crop, TARGET));
const landedAt = frames[first]?.at ?? 0;
await sleep(STILL_MS);
const settled = frames.length - 1;

send({ bitrate: 5_000_000 });
send({ keyframe: true });
await sleep(2000);
const reference = frames.length - 1;
helper.stdin.end();
await Promise.race([helper.exited, sleep(3000).then(() => helper.kill())]);
await reader;
page.kill();
await page.exited;

const h264 = join(out, `sharp-${name}.h264`);
writeFileSync(h264, Buffer.concat(chunks));
const png = (label: string) => join(out, `sharp-${name}-${label}.png`);
const extract = (index: number, label: string) =>
  run(["ffmpeg", "-v", "error", "-y", "-i", h264, "-vf", `select=eq(n\\,${index})`, "-frames:v", "1", "-update", "1", png(label)]);
extract(first, "first");
extract(settled, "settled");
extract(reference, "reference");

// PSNR of every frame against the reference, luma only: text is black on white.
const stats = join(out, `sharp-${name}.psnr`);
const compared = run(["ffmpeg", "-v", "error", "-i", h264, "-loop", "1", "-i", png("reference"), "-lavfi", `[0:v][1:v]psnr=stats_file=${stats}:shortest=1`, "-f", "null", "-"]);
if (compared.code !== 0) failures.push(`ffmpeg could not compare the frames: ${compared.stderr.slice(0, 200)}`);
const psnr = (await Bun.file(stats).text()).split("\n").map((line) => Number(line.match(/psnr_y:(\S+)/)?.[1]));

const during = frames.slice(first, settled + 1);
// The picture a viewer holds this long after landing.
const after = (ms: number) => first + Math.max(0, during.findLastIndex((f) => f.at - landedAt <= ms));
const readable = during.findIndex((_, i) => psnr[first + i]! >= READABLE_DB);
const bytes = during.reduce((n, f) => n + f.bytes, 0);
console.log(`view ${JSON.stringify(TARGET)} at ${bitrate / 1000} kbps`);
console.log(`first frame on the text: ${frames[first]?.bytes} bytes${frames[first]?.key ? ", a key frame" : ""}`);
console.log(`luma PSNR against the reference: ${[0, 250, 500, 1000, 2000, STILL_MS].map((ms) => `${psnr[after(ms)]?.toFixed(1)} dB at ${ms} ms`).join(", ")}`);
console.log(`${READABLE_DB} dB, where 11 point text reads without effort: ${readable < 0 ? `not within ${STILL_MS} ms` : `${(during[readable]!.at - landedAt).toFixed(0)} ms after landing`}`);
console.log(`${during.length} frames and ${bytes} bytes in the ${STILL_MS} ms after landing, ${Math.round((bytes * 8) / STILL_MS)} kbps, largest ${Math.max(...during.map((f) => f.bytes))} bytes`);
const tail = during.filter((f) => f.at - landedAt > STILL_MS - 1000);
console.log(`last second of it: ${tail.length} frames, ${tail.reduce((n, f) => n + f.bytes, 0)} bytes`);
console.log(`reference: ${frames[reference]?.bytes} bytes. Pictures: ${png("first")}, ${png("settled")}, ${png("reference")}`);
if (!(psnr[settled]! > psnr[first]! + 3)) failures.push(`the still picture did not get sharper: ${psnr[first]?.toFixed(1)} dB on landing, ${psnr[settled]?.toFixed(1)} dB ${STILL_MS} ms later`);
console.log(failures.length ? `FAIL\n  ${failures.join("\n  ")}` : "PASS");
process.exit(failures.length ? 1 : 0);
