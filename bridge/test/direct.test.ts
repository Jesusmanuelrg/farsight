import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { DIRECT, FRAME_KEY, FRAME_PROBE_END } from "../../shared/protocol.ts";
import { startBridge, type BridgeOptions } from "../src/bridge.ts";
import { KEY, TestClient } from "./client.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function watching(extra: Partial<BridgeOptions> = {}) {
  const bridge = startBridge({ port: 0, helper: join(import.meta.dir, "..", "dev", "fake-helper.ts"), accessKey: KEY, log: () => {}, ...extra });
  cleanup.push(() => bridge.stop());
  const client = await TestClient.connect(bridge.port);
  cleanup.push(() => client.close());
  client.send({ t: "hello", h264: true });
  await client.next("frame");
  return client;
}

// What the glasses do: a peer connection with no servers, one channel, the offer on the WebSocket.
async function offer(client: TestClient, label: string) {
  const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
  cleanup.push(() => pc.close());
  const channel = pc.createDataChannel(label);
  const got: Buffer[] = [];
  channel.onMessage.subscribe((data) => void got.push(data as Buffer));
  await pc.setLocalDescription(await pc.createOffer());
  client.send({ t: "rtc", sdp: pc.localDescription!.sdp });
  return { pc, channel, got };
}

async function until(ok: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!ok() && Date.now() < deadline) await sleep(10);
  return ok();
}
const opened = (channel: RTCDataChannel) => until(() => channel.readyState === "open");

test("video moves to the direct path at a key frame and leaves the WebSocket", async () => {
  const client = await watching();
  const { pc, channel, got } = await offer(client, DIRECT.video);
  await pc.setRemoteDescription({ type: "answer", sdp: (await client.next("rtc")).sdp });
  expect(await opened(channel)).toBe(true);
  expect(await until(() => got.length >= 5)).toBe(true);
  expect(got[0]!.readUInt8(0)).toBe(FRAME_KEY);
  // Sequence numbers are one series over both paths, so the glasses can tell what is late.
  const direct = got.map((frame) => frame.readUInt32LE(9));
  expect(direct).toEqual(direct.map((_, index) => direct[0]! + index));
  const onSocket = client.peekAll().filter((msg) => msg.t === "frame");
  expect(onSocket.every((frame) => frame.seq < direct[0]!)).toBe(true);
});

test("when the direct path closes, video is back on the WebSocket from a key frame", async () => {
  const client = await watching();
  const { pc, channel, got } = await offer(client, DIRECT.video);
  await pc.setRemoteDescription({ type: "answer", sdp: (await client.next("rtc")).sdp });
  expect(await opened(channel)).toBe(true);
  expect(await until(() => got.length >= 1)).toBe(true);
  await pc.close();
  const last = got.at(-1)!.readUInt32LE(9);
  const resumed = (await client.through((msg) => msg.t === "frame" && msg.seq > last, 10_000)).at(-1);
  expect(resumed).toMatchObject({ t: "frame", kind: FRAME_KEY });
});

test("the glasses can call the direct path off, and video is back on the WebSocket at once", async () => {
  const client = await watching();
  const { pc, channel, got } = await offer(client, DIRECT.video);
  await pc.setRemoteDescription({ type: "answer", sdp: (await client.next("rtc")).sdp });
  expect(await opened(channel)).toBe(true);
  expect(await until(() => got.length >= 1)).toBe(true);
  client.send({ t: "rtc", sdp: null });
  const last = () => got.at(-1)!.readUInt32LE(9);
  const resumed = (await client.through((msg) => msg.t === "frame" && msg.seq > last(), 10_000)).at(-1);
  expect(resumed).toMatchObject({ t: "frame", kind: FRAME_KEY });
});

test("a probe channel is answered with a megabyte and an end mark", async () => {
  const client = await watching();
  const { pc, got } = await offer(client, DIRECT.probe);
  await pc.setRemoteDescription({ type: "answer", sdp: (await client.next("rtc")).sdp });
  expect(await until(() => got.at(-1)?.readUInt8(0) === FRAME_PROBE_END)).toBe(true);
  expect(got.reduce((bytes, chunk) => bytes + chunk.length, 0)).toBe(DIRECT.probeBytes + 1);
  // A probe is not a viewer: the video stays where it was.
  client.peekAll();
  expect((await client.next("frame")).t).toBe("frame");
});

test("with the direct path off an offer gets no answer and video stays on the WebSocket", async () => {
  const client = await watching({ direct: false });
  await offer(client, DIRECT.video);
  await sleep(500);
  expect(client.peekAll().some((msg) => msg.t === "rtc")).toBe(false);
  expect((await client.next("frame")).t).toBe("frame");
});

test("an offer that is no offer is ignored and the connection stays up", async () => {
  const client = await watching();
  client.send({ t: "rtc", sdp: "not sdp" });
  client.send({ t: "ping", id: 3 });
  expect((await client.next("pong")).id).toBe(3);
});
