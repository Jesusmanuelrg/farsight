import { expect, test } from "bun:test";
import { join } from "node:path";
import { HELPER_EXIT_BUSY, HELPER_LOG, HELPER_STATUS, HELPER_VIDEO, VIDEO } from "../../shared/protocol.ts";

// The Swift helper cannot import protocol.ts, so it repeats these numbers. A change on one side only breaks the stream.
test("the Swift helper repeats the protocol's numbers", async () => {
  const swift = await Bun.file(join(import.meta.dir, "..", "..", "mac-helper", "Sources", "mac-helper", "Records.swift")).text();
  const number = (name: string) => Number(swift.match(new RegExp(`${name}(?:: \\w+)? = ([\\d_]+)`))?.[1]?.replaceAll("_", ""));
  expect({
    width: number("static let width"),
    height: number("static let height"),
    fps: number("static let fps"),
    bitrate: number("static let bitrate"),
    exitBusy: number("let exitBusy"),
    video: number("case video"),
    status: number("case status"),
    log: number("case log"),
  }).toEqual({
    width: VIDEO.width,
    height: VIDEO.height,
    fps: VIDEO.fps,
    bitrate: VIDEO.bitrate,
    exitBusy: HELPER_EXIT_BUSY,
    video: HELPER_VIDEO,
    status: HELPER_STATUS,
    log: HELPER_LOG,
  });
});
