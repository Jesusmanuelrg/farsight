// Contract between the three parts: mac-helper (Swift), bridge (Bun), glasses (web app).

export const ZOOMS = ["wide", "normal", "close"] as const;
export type Zoom = (typeof ZOOMS)[number];
// The view is a crop of one display: the square of some side around some point, cut to the display. The side runs
// from VIEW.minSide points to the display's longer edge, where the crop is the whole display, letterboxed.
// The names are coarse labels of it. wide: the whole display. close: a side of 300 points or less. normal: between.
// A crop follows the cursor: it moves only when the cursor nears its edge.
export const VIEW = { minSide: 150, step: Math.SQRT2, maxZoomBy: 4 };

export type View = { display: number; zoom: Zoom };

// off: not running. idle: waiting. voice: a voice session is open and Skydive is listening. working: busy, no voice session.
export const SKYDIVE_STATES = ["off", "idle", "voice", "working"] as const;
export type SkydiveState = (typeof SKYDIVE_STATES)[number];
export type SkydiveAction = "voice.start" | "voice.end" | "stop";

export type HelperStatus = {
  view: View;
  displaySize: { width: number; height: number }; // points of the display in view. Crops are inside it
  displayCount: number;
  screenCapture: boolean;
  accessibility: boolean;
  skydive: SkydiveState; // read from Skydive's own menu about once a second. "off" without Accessibility
};

export const COMMANDS = ["display.next", "display.prev", "zoom.in", "zoom.out", "stop"] as const;
export type Command = (typeof COMMANDS)[number];
export type ViewStep = Exclude<Command, "stop">;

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
  | { t: "zoom"; by: number } // closer by this factor, farther below one. zoom.in is by VIEW.step
  | { t: "rtc"; sdp: string | null } // an offer for the direct path, with its candidates. null: the path is gone, use the socket
  | { t: "talk"; on: boolean }
  | { t: "behind" } // the frames arrive late: hold the video
  | { t: "caught" } // the answer to held: start again, with a key frame
  | { t: "ping"; id: number };

export type ServerMsg =
  | ({ t: "status" } & HelperStatus)
  | { t: "notice"; level: "info" | "error"; text: string }
  | { t: "talk"; on: boolean } // on: the Mac is playing this client's voice. off: it stopped, for any reason
  | { t: "rtc"; sdp: string } // the answer to an offer
  | { t: "held" } // the answer to behind. No video follows it until the client says caught
  | { t: "pong"; id: number; serverNow: number };

// Bridge to glasses, binary WebSocket message, little endian:
//   u8 kind (1 = H.264 delta, 2 = H.264 key) | f64 captureMs (the Mac's wall clock when the helper captured it) | u32 seq | frame view | Annex B access unit
// The frame view says what the picture shows, so the glasses can move it themselves before the next one arrives:
//   u16 x | u16 y | u16 width | u16 height (the crop, in points of the display) | u16 x | u16 y (the cursor, or NO_CURSOR twice)
export const FRAME_VIEW_BYTES = 12;
export const FRAME_VIEW_AT = 13;
export const FRAME_HEADER_BYTES = FRAME_VIEW_AT + FRAME_VIEW_BYTES;
export const NO_CURSOR = 0xffff;
export const FRAME_DELTA = 1;
export const FRAME_KEY = 2;
export const VIDEO = { width: 600, height: 600, fps: 30, codec: "avc1.42E01F", bitrate: 350_000 };

// A link that carries less than the video queues it, in buffers the bridge cannot see, and the picture runs ever
// later. The glasses see it: each frame says when it was captured. After BEHIND.frames frames in a row older than
// BEHIND.ageMs they say behind. The bridge sends that client no more video and says held, on the WebSocket, which
// keeps its order: when held arrives, all that was queued has arrived. The glasses answer caught and get a key frame.
// That key frame is the largest thing sent, so the frames right after it are late on any link: the glasses say
// nothing more until BEHIND.settleMs after they painted it.
export const BEHIND = { ageMs: 700, frames: 10, settleMs: 2000 };
// Holding the video does not make it fit the link. Every behind also takes the bitrate down by BITRATE.down, to
// BITRATE.floor at the least. Each BITRATE.quietMs without a behind takes it up by BITRATE.up, to the configured
// one at the most. Up is the smaller step, so a link that cannot carry more is asked to seldom.
export const BITRATE = { down: 0.7, up: 1.15, floor: 100_000, quietMs: 20_000 };

// The direct path. Every video frame otherwise travels Mac, tunnel, glasses, also when both are on one network.
// The glasses offer a WebRTC peer connection with no servers, so only addresses on the local network are tried, and
// open a data channel on it. The offer and the answer travel on the WebSocket, which stays open for everything else.
// While the channel named DIRECT.video is open the bridge sends the video messages there instead, unchanged.
// A channel named DIRECT.probe is answered with DIRECT.probeBytes of filler in messages of kind FRAME_PROBE,
// then one of kind FRAME_PROBE_END: a measure of what the path carries.
export const DIRECT = { video: "video", probe: "probe", probeBytes: 1_000_000, chunkBytes: 16_000, openWithinMs: 8000, stalledMs: 2000 };
export const FRAME_PROBE = 4;
export const FRAME_PROBE_END = 5;

// Helper stdout, a stream of records, little endian:
//   u32 bodyLength | u8 type | body
//   type 1, video: u8 key (0 or 1) | f64 captureMs (wall clock, ms since epoch) | frame view | Annex B access unit with SPS and PPS before each key frame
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
  | { pan: { dx: number; dy: number } } // fractions of the view
  | { zoom: number } // closer by this factor, around the cursor when it is in view, else around the center
  | { keyframe: true }
  | { bitrate: number }
  | { skydive: SkydiveAction }; // pressed in Skydive's Session menu. Needs Accessibility permission. Safe to repeat.

// Only one helper captures per Mac user. A helper started while another one runs writes a log record
// and exits with this code before it touches ScreenCaptureKit.
export const HELPER_EXIT_BUSY = 75;
