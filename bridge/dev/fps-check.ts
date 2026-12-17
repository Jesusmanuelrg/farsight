// Acts as a glasses client and measures received frames per second.
// Usage: bun dev/fps-check.ts <ws url with ?k=key> [seconds]
import { FRAME_KEY } from "../../shared/protocol.ts";

const url = process.argv[2];
if (!url) {
  console.error("usage: bun dev/fps-check.ts <ws url with ?k=key> [seconds]");
  process.exit(2);
}
const seconds = Number(process.argv[3] ?? 5);
const MIN_FPS = 25;

const ws = new WebSocket(url);
ws.binaryType = "arraybuffer";
let frames = 0;
let bytes = 0;
let keys = 0;
let startedAt = 0;

ws.onopen = () => ws.send(JSON.stringify({ t: "hello", h264: true }));
ws.onerror = () => {
  console.error(`cannot connect to ${url}`);
  process.exit(2);
};
ws.onmessage = (event) => {
  if (typeof event.data === "string") return;
  const kind = new DataView(event.data).getUint8(0);
  if (!startedAt) {
    if (kind !== FRAME_KEY) {
      console.error("first frame was not a key frame");
      process.exit(1);
    }
    startedAt = performance.now();
    setTimeout(finish, seconds * 1000);
    return;
  }
  frames++;
  bytes += event.data.byteLength;
  if (kind === FRAME_KEY) keys++;
};

function finish() {
  const elapsed = (performance.now() - startedAt) / 1000;
  const fps = frames / elapsed;
  console.log(`${frames} frames in ${elapsed.toFixed(2)} s = ${fps.toFixed(1)} fps, ${Math.round((bytes * 8) / elapsed / 1000)} kbps, ${keys} key frames`);
  process.exit(fps >= MIN_FPS ? 0 : 1);
}
setTimeout(() => {
  if (!startedAt) {
    console.error("no key frame within 10 s");
    process.exit(1);
  }
}, 10_000);
