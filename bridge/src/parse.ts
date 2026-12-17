// The two boundaries: helper stdout records and client WebSocket messages.
// Everything past these functions trusts the types.
import {
  HELPER_LOG,
  HELPER_STATUS,
  HELPER_VIDEO,
  MAX_PAN,
  SKYDIVE_STATES,
  COMMANDS as COMMAND_LIST,
  FRAME_VIEW_BYTES,
  VIEW,
  ZOOMS,
  type ClientMsg,
  type Command,
  type HelperStatus,
} from "../../shared/protocol.ts";

export type HelperRecord =
  | { type: "video"; key: boolean; captureMs: number; view: Uint8Array; accessUnit: Uint8Array } // view: the frame view, as it travels
  | { type: "status"; status: HelperStatus }
  | { type: "log"; text: string };

const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const RECORD_HEADER_BYTES = 5;
const VIDEO_VIEW_AT = 9;
const VIDEO_HEADER_BYTES = VIDEO_VIEW_AT + FRAME_VIEW_BYTES;
// An offer with its candidates is the longest message a client sends.
const MAX_CLIENT_MSG = 16_000;
const COMMANDS = new Set<string>(COMMAND_LIST);
const text = new TextDecoder();

function parseHelperStatus(json: string): HelperStatus {
  const v = JSON.parse(json);
  const ok =
    Number.isInteger(v?.displayCount) &&
    v.displayCount >= 1 &&
    Number.isInteger(v.view?.display) &&
    v.view.display >= 0 &&
    v.view.display < v.displayCount &&
    ZOOMS.includes(v.view.zoom) &&
    Number.isInteger(v.displaySize?.width) &&
    Number.isInteger(v.displaySize.height) &&
    v.displaySize.width > 0 &&
    v.displaySize.height > 0 &&
    typeof v.screenCapture === "boolean" &&
    typeof v.accessibility === "boolean" &&
    SKYDIVE_STATES.includes(v.skydive);
  if (!ok) throw new Error(`invalid helper status: ${json.slice(0, 200)}`);
  return {
    view: { display: v.view.display, zoom: v.view.zoom },
    displaySize: { width: v.displaySize.width, height: v.displaySize.height },
    displayCount: v.displayCount,
    screenCapture: v.screenCapture,
    accessibility: v.accessibility,
    skydive: v.skydive,
  };
}

function parseRecord(type: number, body: Buffer): HelperRecord {
  if (type === HELPER_VIDEO) {
    if (body.length <= VIDEO_HEADER_BYTES) throw new Error("video record too short");
    const key = body.readUInt8(0);
    if (key > 1) throw new Error(`invalid key flag ${key}`);
    return {
      type: "video",
      key: key === 1,
      captureMs: body.readDoubleLE(1),
      view: body.subarray(VIDEO_VIEW_AT, VIDEO_HEADER_BYTES),
      accessUnit: body.subarray(VIDEO_HEADER_BYTES),
    };
  }
  if (type === HELPER_STATUS) return { type: "status", status: parseHelperStatus(text.decode(body)) };
  if (type === HELPER_LOG) return { type: "log", text: text.decode(body) };
  throw new Error(`unknown helper record type ${type}`);
}

// Returns a function to feed with stdout chunks. It throws when the stream is not the helper format.
export function createRecordParser(onRecord: (record: HelperRecord) => void) {
  let pending: Buffer = Buffer.alloc(0);
  return (chunk: Uint8Array) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
    for (;;) {
      if (pending.length < RECORD_HEADER_BYTES) return;
      const bodyLength = pending.readUInt32LE(0);
      if (bodyLength > MAX_RECORD_BYTES) throw new Error(`helper record of ${bodyLength} bytes`);
      const end = RECORD_HEADER_BYTES + bodyLength;
      if (pending.length < end) return;
      onRecord(parseRecord(pending.readUInt8(4), pending.subarray(RECORD_HEADER_BYTES, end)));
      pending = pending.subarray(end);
    }
  };
}

export function parseClientMsg(raw: string): ClientMsg | null {
  if (raw.length > MAX_CLIENT_MSG) return null;
  let v: any;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (v?.t === "hello" && typeof v.h264 === "boolean") return { t: "hello", h264: v.h264 };
  if (v?.t === "cmd" && COMMANDS.has(v.name)) return { t: "cmd", name: v.name as Command };
  if (v?.t === "pan" && Number.isFinite(v.dx) && Number.isFinite(v.dy)) {
    const limit = (n: number) => Math.min(Math.max(n, -MAX_PAN), MAX_PAN);
    return { t: "pan", dx: limit(v.dx), dy: limit(v.dy) };
  }
  if (v?.t === "zoom" && Number.isFinite(v.by) && v.by > 0) {
    return { t: "zoom", by: Math.min(Math.max(v.by, 1 / VIEW.maxZoomBy), VIEW.maxZoomBy) };
  }
  if (v?.t === "rtc" && (typeof v.sdp === "string" || v.sdp === null)) return { t: "rtc", sdp: v.sdp };
  if (v?.t === "talk" && typeof v.on === "boolean") return { t: "talk", on: v.on };
  if (v?.t === "ping" && Number.isFinite(v.id)) return { t: "ping", id: v.id };
  if (v?.t === "behind" || v?.t === "caught") return { t: v.t };
  return null;
}
