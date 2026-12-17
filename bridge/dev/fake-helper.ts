// Stands in for mac-helper: same stdio format, video from ffmpeg's moving test picture.
// Its view is arithmetic only: the frames say which crop they show, and the picture stays the test picture.
// ffmpeg cannot make a key frame on demand. It makes one every KEY_INTERVAL frames, and the fake calls it a key frame
// only at the start and after a keyframe command, so a viewer that needs one gets none until the bridge asks.
// FAKE_ACCESSIBILITY=1 reports the Accessibility permission as granted.
// FAKE_BUSY=1 behaves like a helper that finds another one capturing: one log record, then exit with HELPER_EXIT_BUSY.
// FAKE_BITRATE sets a constant bitrate, padded with filler, to flood a client in the slow client test.
// FAKE_STILL=1 is a screen that does not change: after the first frame, only the key frames asked for are sent.
// FAKE_GARBAGE=1 writes a record of no known type after the first status.
// FAKE_DEAF=1 ignores SIGTERM.
import { spawn } from "node:child_process";
import {
  HELPER_EXIT_BUSY,
  HELPER_LOG,
  HELPER_STATUS,
  HELPER_VIDEO,
  VIDEO,
  ZOOMS,
  type HelperStatus,
  type Zoom,
} from "../../shared/protocol.ts";
import { panned, zoomed, type Crop } from "../../shared/view.ts";

const PICTURE = `testsrc2=size=${VIDEO.width}x${VIDEO.height}:rate=${VIDEO.fps}`;
const KEY_INTERVAL = 6;
const bitrate = Number(process.env.FAKE_BITRATE ?? VIDEO.bitrate);
const x264Params = `aud=1:repeat-headers=1${process.env.FAKE_BITRATE ? ":nal-hrd=cbr" : ""}`;

const status: HelperStatus = {
  view: { display: 0, zoom: "normal" },
  displaySize: { width: 1200, height: 800 },
  displayCount: 2,
  screenCapture: true,
  accessibility: process.env.FAKE_ACCESSIBILITY === "1",
  skydive: "idle",
};

const SIDES: Record<Zoom, number> = { wide: Infinity, normal: 600, close: 300 };
const whole: Crop = { x: 0, y: 0, ...status.displaySize };
let crop = whole;
// The crop of a named zoom, around the center of the one before.
function setZoom(zoom: Zoom) {
  status.view.zoom = zoom;
  crop = zoomed(crop, status.displaySize, null, Math.max(crop.width, crop.height) / SIDES[zoom]);
}
setZoom(status.view.zoom);

const out = Bun.stdout.writer();
function emit(type: number, body: Uint8Array) {
  const head = Buffer.alloc(5);
  head.writeUInt32LE(body.length, 0);
  head.writeUInt8(type, 4);
  out.write(head);
  out.write(body);
  out.flush();
}
const emitStatus = () => emit(HELPER_STATUS, Buffer.from(JSON.stringify(status)));
const emitLog = (text: string) => emit(HELPER_LOG, Buffer.from(text));

if (process.env.FAKE_BUSY === "1") {
  emitLog("another mac-helper is already capturing this Mac. This one exits.");
  process.exit(HELPER_EXIT_BUSY);
}

const AUD = Buffer.from([0, 0, 0, 1, 9]);
const IDR_4 = Buffer.from([0, 0, 0, 1, 0x65]);
const IDR_3 = Buffer.from([0, 0, 1, 0x65]);

let keyWanted = true;
function emitAccessUnit(unit: Buffer) {
  const key = keyWanted && (unit.includes(IDR_4) || unit.includes(IDR_3));
  if (key) keyWanted = false;
  else if (process.env.FAKE_STILL === "1") return;
  const head = Buffer.alloc(21);
  head.writeUInt8(key ? 1 : 0, 0);
  head.writeDoubleLE(Date.now(), 1);
  [crop.x, crop.y, crop.width, crop.height, crop.x + crop.width / 2, crop.y + crop.height / 2].forEach((value, index) => head.writeUInt16LE(value, 9 + 2 * index));
  emit(HELPER_VIDEO, Buffer.concat([head, unit]));
}

const kbps = Math.round(bitrate / 1000);
const ffmpeg = spawn(
  "ffmpeg",
  [
    "-hide_banner", "-loglevel", "fatal", "-re", "-f", "lavfi", "-i", PICTURE,
    "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-profile:v", "baseline",
    "-pix_fmt", "yuv420p", "-b:v", `${kbps}k`, "-maxrate", `${kbps}k`, "-bufsize", `${Math.round(kbps / 2)}k`,
    "-g", String(KEY_INTERVAL), "-x264-params", x264Params,
    "-f", "h264", "-flush_packets", "1", "pipe:1",
  ],
  { stdio: ["ignore", "pipe", "inherit"] },
);

let pending = Buffer.alloc(0);
ffmpeg.stdout.on("data", (chunk: Buffer) => {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    const next = pending.indexOf(AUD, AUD.length);
    if (next < 0) return;
    emitAccessUnit(pending.subarray(0, next));
    pending = pending.subarray(next);
  }
});
ffmpeg.on("exit", (code) => process.exit(code ?? 1));
process.on("exit", () => ffmpeg.kill("SIGKILL"));

emitStatus();
if (process.env.FAKE_GARBAGE === "1") emit(99, Buffer.alloc(1));
if (process.env.FAKE_DEAF === "1") process.on("SIGTERM", () => {});
emitLog(`fake helper sending a test picture at ${kbps} kbps`);

for await (const line of console) {
  let command: any;
  try {
    command = JSON.parse(line);
  } catch {
    emitLog(`not JSON: ${line}`);
    continue;
  }
  if (command.step) {
    const { display, zoom } = status.view;
    const zoomIndex = ZOOMS.indexOf(zoom);
    const next: Record<string, HelperStatus["view"]> = {
      "display.next": { display: (display + 1) % status.displayCount, zoom },
      "display.prev": { display: (display + status.displayCount - 1) % status.displayCount, zoom },
      "zoom.in": { display, zoom: ZOOMS[Math.min(zoomIndex + 1, ZOOMS.length - 1)]! },
      "zoom.out": { display, zoom: ZOOMS[Math.max(zoomIndex - 1, 0)]! },
    };
    if (next[command.step]) {
      status.view.display = next[command.step]!.display;
      setZoom(next[command.step]!.zoom);
      emitStatus();
    } else {
      emitLog(`invalid step: ${line}`);
    }
  } else if (command.view) {
    const { display, zoom } = command.view;
    if (Number.isInteger(display) && display >= 0 && display < status.displayCount && ZOOMS.includes(zoom)) {
      status.view.display = display;
      setZoom(zoom);
      emitStatus();
    } else {
      emitLog(`invalid view: ${line}`);
    }
  } else if (command.pan) {
    crop = panned(crop, status.displaySize, command.pan.dx, command.pan.dy);
    emitLog(`pan ${command.pan.dx} ${command.pan.dy}`);
  } else if (command.zoom) {
    emitLog(`zoom ${command.zoom}`);
  } else if (command.keyframe) {
    keyWanted = true;
  } else if (command.bitrate) {
    emitLog(`bitrate ${command.bitrate}`);
  } else if (command.skydive) {
    emitLog(`skydive ${command.skydive}`);
    status.skydive = command.skydive === "voice.start" ? "voice" : "idle";
    emitStatus();
  }
}
// stdin closed: the bridge is gone.
process.exit(0);
