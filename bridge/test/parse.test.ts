import { expect, test } from "bun:test";
import { HELPER_LOG, HELPER_STATUS, HELPER_VIDEO, MAX_PAN, VIEW, type ClientMsg, type HelperStatus } from "../../shared/protocol.ts";
import { createRecordParser, parseClientMsg, type HelperRecord } from "../src/parse.ts";

function record(type: number, body: Uint8Array, length = body.length) {
  const head = Buffer.alloc(5);
  head.writeUInt32LE(length, 0);
  head.writeUInt8(type, 4);
  return Buffer.concat([head, body]);
}

function parsed(...chunks: Uint8Array[]) {
  const records: HelperRecord[] = [];
  const feed = createRecordParser((found) => records.push(found));
  for (const chunk of chunks) feed(chunk);
  return records;
}

const view = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0]);
const status: HelperStatus = {
  view: { display: 0, zoom: "normal" },
  displaySize: { width: 2, height: 2 },
  displayCount: 1,
  screenCapture: true,
  accessibility: true,
  skydive: "idle",
};
const statusRecord = (value: object) => record(HELPER_STATUS, Buffer.from(JSON.stringify(value)));
const videoHead = (key: number) => Buffer.concat([Buffer.from([key]), Buffer.from(new Float64Array([1234.5]).buffer), view]);

test("records come out whole and in order, wherever the stream is cut into chunks", () => {
  const stream = Buffer.concat([
    record(HELPER_LOG, Buffer.from("one")),
    record(HELPER_VIDEO, Buffer.concat([videoHead(1), Buffer.from([7, 8, 9])])),
    statusRecord({ ...status, unknown: 1 }),
    record(HELPER_LOG, Buffer.from("")),
  ]);
  const records: HelperRecord[] = [
    { type: "log", text: "one" },
    { type: "video", key: true, captureMs: 1234.5, view, accessUnit: Buffer.from([7, 8, 9]) },
    { type: "status", status },
    { type: "log", text: "" },
  ];
  expect(parsed(stream)).toEqual(records);
  for (let cut = 1; cut < stream.length; cut++) expect(parsed(stream.subarray(0, cut), stream.subarray(cut))).toEqual(records);
  expect(parsed(...[...stream].map((byte) => Buffer.from([byte])))).toEqual(records);
});

test("a stream that is not the helper's format is refused", () => {
  const refused: [string, Buffer][] = [
    ["helper record of", record(HELPER_LOG, Buffer.alloc(0), 9_000_000)],
    ["unknown helper record type 99", record(99, Buffer.from([0]))],
    ["video record too short", record(HELPER_VIDEO, videoHead(0))],
    ["invalid key flag 2", record(HELPER_VIDEO, Buffer.concat([videoHead(2), Buffer.from([7])]))],
    ["invalid helper status", statusRecord({ ...status, view: { display: 1, zoom: "normal" } })],
    ["invalid helper status", statusRecord({ ...status, skydive: "asleep" })],
  ];
  for (const [message, bytes] of refused) expect(() => parsed(bytes)).toThrow(message);
});

test("client messages are taken as the protocol has them, limited, or not at all", () => {
  const cases: [string, ClientMsg | null][] = [
    ['{"t":"hello","h264":true,"more":1}', { t: "hello", h264: true }],
    ['{"t":"hello"}', null],
    ['{"t":"cmd","name":"zoom.in"}', { t: "cmd", name: "zoom.in" }],
    ['{"t":"cmd","name":"rm -rf"}', null],
    ['{"t":"pan","dx":0.25,"dy":-0.5}', { t: "pan", dx: 0.25, dy: -0.5 }],
    ['{"t":"pan","dx":40,"dy":-40}', { t: "pan", dx: MAX_PAN, dy: -MAX_PAN }],
    ['{"t":"pan","dx":"1","dy":0}', null],
    ['{"t":"zoom","by":2}', { t: "zoom", by: 2 }],
    ['{"t":"zoom","by":1000}', { t: "zoom", by: VIEW.maxZoomBy }],
    ['{"t":"zoom","by":0.001}', { t: "zoom", by: 1 / VIEW.maxZoomBy }],
    ['{"t":"zoom","by":-2}', null],
    ['{"t":"zoom","by":0}', null],
    ['{"t":"rtc","sdp":"v=0"}', { t: "rtc", sdp: "v=0" }],
    ['{"t":"rtc","sdp":null}', { t: "rtc", sdp: null }],
    ['{"t":"rtc"}', null],
    ['{"t":"talk","on":false}', { t: "talk", on: false }],
    ['{"t":"talk","on":1}', null],
    ['{"t":"ping","id":7}', { t: "ping", id: 7 }],
    ['{"t":"ping"}', null],
    ['{"t":"behind"}', { t: "behind" }],
    ['{"t":"caught","more":1}', { t: "caught" }],
    ['{"t":"nothing"}', null],
    ["null", null],
    ["not json", null],
    [`{"t":"rtc","sdp":"${"a".repeat(16_000)}"}`, null],
  ];
  for (const [raw, msg] of cases) expect([raw, parseClientMsg(raw)]).toEqual([raw, msg]);
});
