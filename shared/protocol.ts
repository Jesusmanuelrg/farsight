// Contract between the three parts: mac-helper (Swift), bridge (Bun), glasses (web app).

export type Zoom = "wide" | "normal" | "close";
export const ZOOMS: Zoom[] = ["wide", "normal", "close"];
// wide: whole display letterboxed. normal: 600x600 points. close: 300x300 points.
// normal and close follow the cursor: the crop moves only when the cursor nears its edge.

export type View = { display: number; zoom: Zoom };

// off: not running. idle: waiting. voice: a voice session is open and Skydive is listening. working: busy, no voice session.
export type SkydiveState = "off" | "idle" | "voice" | "working";
export const SKYDIVE_STATES: SkydiveState[] = ["off", "idle", "voice", "working"];
export type SkydiveAction = "voice.start" | "voice.end" | "stop";

export type HelperStatus = {
  view: View;
  displayCount: number;
  screenCapture: boolean;
  accessibility: boolean;
  skydive: SkydiveState; // read from Skydive's own menu about once a second. "off" without Accessibility
};

export type ViewStep = "display.next" | "display.prev" | "zoom.in" | "zoom.out";
export type Command = ViewStep | "stop";
export const COMMANDS: Command[] = ["display.next", "display.prev", "zoom.in", "zoom.out", "stop"];

// The glasses deliver Neural Band swipes as arrow keys and pinch as Enter.
export const KEYMAP: Record<string, ViewStep> = {
  ArrowLeft: "display.prev",
  ArrowRight: "display.next",
  ArrowUp: "zoom.in",
  ArrowDown: "zoom.out",
};
// One pinch starts or ends a talk. A second pinch within DOUBLE_PINCH_MS of the first is "stop" instead.
export const PINCH_KEY = "Enter";
export const DOUBLE_PINCH_MS = 400;

// A talk is one stretch of the wearer speaking. The glasses record it as one WebM/Opus stream and send it
// in chunks, as binary WebSocket messages, between talk on and talk off. The Mac plays it into the virtual microphone.
export const TALK = { mimeType: "audio/webm;codecs=opus", bitsPerSecond: 24_000, chunkMs: 60, maxChunkBytes: 64_000 };

// The band reports a pinch as a pointer press at the display center. Released within TAP_MS without moving, it is a pinch.
// Held, it becomes a drag: pointer moves follow the hand until release.
export const TAP_MS = 300;
// A drag moves a zoomed view. dx and dy are fractions of the view's own size, at most MAX_PAN per message.
export const MAX_PAN = 1;

export type ClientMsg =
  | { t: "hello"; h264: boolean }
  | { t: "cmd"; name: Command }
  | { t: "pan"; dx: number; dy: number }
  | { t: "talk"; on: boolean }
  | { t: "ping"; id: number };

export type ServerMsg =
  | ({ t: "status" } & HelperStatus)
  | { t: "notice"; level: "info" | "error"; text: string }
  | { t: "talk"; on: boolean } // on: the Mac is playing this client's voice. off: it stopped, for any reason
  | { t: "pong"; id: number; serverNow: number };

// Bridge to glasses, binary WebSocket message, little endian:
//   u8 kind (1 = H.264 delta, 2 = H.264 key) | f64 captureMs (bridge wall clock) | u32 seq | Annex B access unit
export const FRAME_HEADER_BYTES = 13;
export const FRAME_DELTA = 1;
export const FRAME_KEY = 2;
export const VIDEO = { width: 600, height: 600, fps: 30, codec: "avc1.42E01F", bitrate: 350_000 };

// Helper stdout, a stream of records, little endian:
//   u32 bodyLength | u8 type | body
//   type 1, video: u8 key (0 or 1) | f64 captureMs (wall clock, ms since epoch) | Annex B access unit with SPS and PPS before each key frame
//   type 2, status: UTF-8 JSON HelperStatus, sent at start and after every change
//   type 3, log: UTF-8 text
export const HELPER_VIDEO = 1;
export const HELPER_STATUS = 2;
export const HELPER_LOG = 3;

// Helper stdin, one JSON object per line.
// The helper alone owns the view. A step is applied to the view the helper has at that moment,
// so steps written back to back all take effect, in order.
export type HelperCommand =
  | { step: ViewStep }
  | { view: View } // absolute, for tools that need one exact view
  | { pan: { dx: number; dy: number } } // fractions of the view. Ignored at the widest zoom
  | { keyframe: true }
  | { bitrate: number }
  | { skydive: SkydiveAction }; // pressed in Skydive's Session menu. Needs Accessibility permission. Safe to repeat.

// Only one helper captures per Mac user. A helper started while another one runs writes a log record
// and exits with this code before it touches ScreenCaptureKit.
export const HELPER_EXIT_BUSY = 75;
