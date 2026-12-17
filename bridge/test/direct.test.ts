import { afterEach, expect, test } from "bun:test";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { DIRECT, FRAME_KEY, FRAME_PROBE_END } from "../../shared/protocol.ts";
import { cleanUp, later, until, watching as watchingBridge, type TestClient } from "./client.ts";

afterEach(cleanUp);

// A client that has video on the WebSocket.
async function watching(...options: Parameters<typeof watchingBridge>) {
  const started = await watchingBridge(...options);
  await started.client.next("frame");
  return started;
}

// What the glasses do: a peer connection with no servers, one channel, the offer on the WebSocket.
async function offer(client: TestClient, label: string) {
  const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
  later(() => pc.close());
  const channel = pc.createDataChannel(label);
  const got: Buffer[] = [];
  channel.onMessage.subscribe((data) => void got.push(data as Buffer));
  await pc.setLocalDescription(await pc.createOffer());
  client.send({ t: "rtc", sdp: pc.localDescription!.sdp });
  return { pc, channel, got };
}

const opened = (channel: RTCDataChannel) => until(() => channel.readyState === "open");

test("video moves to the direct path at a key frame and leaves the WebSocket", async () => {
  const { client } = await watching();
  const { pc, channel, got } = await offer(client, DIRECT.video);
  await pc.setRemoteDescription({ type: "answer", sdp: (await client.next("rtc")).sdp });
  expect(await opened(channel)).toBe(true);
  expect(await until(() => got.length >= 5)).toBe(true);
  expect(got[0]!.readUInt8(0)).toBe(FRAME_KEY);
  // Sequence numbers are one series over both paths, so the glasses can tell what is late.
  const direct = got.map((frame) => frame.readUInt32LE(9));
  expect(direct).toEqual(direct.map((_, index) => direct[0]! + index));
  const onSocket = (await client.fence()).filter((msg) => msg.t === "frame");
  expect(onSocket.every((frame) => frame.seq < direct[0]!)).toBe(true);
});

test("when the direct path closes, video is back on the WebSocket from a key frame", async () => {
  const { client } = await watching();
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
  const { client } = await watching();
  const { pc, channel, got } = await offer(client, DIRECT.video);
  await pc.setRemoteDescription({ type: "answer", sdp: (await client.next("rtc")).sdp });
  expect(await opened(channel)).toBe(true);
  expect(await until(() => got.length >= 1)).toBe(true);
  client.send({ t: "rtc", sdp: null });
  const last = () => got.at(-1)!.readUInt32LE(9);
  const resumed = (await client.through((msg) => msg.t === "frame" && msg.seq > last(), 10_000)).at(-1);
  expect(resumed).toMatchObject({ t: "frame", kind: FRAME_KEY });
});

test("a client that says it is behind on the direct path is back on the WebSocket when it has caught up", async () => {
  const { client } = await watching({ keyFrameGapMs: 50 });
  const { pc, channel, got } = await offer(client, DIRECT.video);
  await pc.setRemoteDescription({ type: "answer", sdp: (await client.next("rtc")).sdp });
  expect(await until(() => got.length >= 1)).toBe(true);
  client.send({ t: "behind" });
  await client.next("held");
  expect(await until(() => channel.readyState === "closed")).toBe(true);
  client.send({ t: "caught" });
  expect((await client.next("frame")).kind).toBe(FRAME_KEY);
});

test("a direct path that stops carrying is given up, and video is back on the WebSocket from a key frame", async () => {
  const { client, logs } = await watching({ slowClientBytes: 2000, directStalledMs: 200 });
  const { pc, got } = await offer(client, DIRECT.video);
  await pc.setRemoteDescription({ type: "answer", sdp: (await client.next("rtc")).sdp });
  expect(await until(() => got.length >= 1)).toBe(true);
  // Nothing leaves this side any more, acknowledgements included, so the bridge's queue for the channel only grows.
  pc.iceTransports[0]!.connection.send = async () => {};
  const resumed = (await client.through((msg) => msg.t === "frame" && msg.seq > got.at(-1)!.readUInt32LE(9), 10_000)).at(-1);
  expect(resumed).toMatchObject({ t: "frame", kind: FRAME_KEY });
  expect(logs.some((line) => line.includes("is stalled on the direct path"))).toBe(true);
}, 15_000);

test("a probe channel is answered with a megabyte and an end mark", async () => {
  const { client } = await watching();
  const { pc, got } = await offer(client, DIRECT.probe);
  await pc.setRemoteDescription({ type: "answer", sdp: (await client.next("rtc")).sdp });
  expect(await until(() => got.at(-1)?.readUInt8(0) === FRAME_PROBE_END)).toBe(true);
  expect(got.reduce((bytes, chunk) => bytes + chunk.length, 0)).toBe(DIRECT.probeBytes + 1);
  // A probe is not a viewer: the video stays where it was.
  const last = (await client.fence()).findLast((msg) => msg.t === "frame")?.seq ?? -1;
  await client.through((msg) => msg.t === "frame" && msg.seq > last);
});

test("with the direct path off an offer gets no answer and video stays on the WebSocket", async () => {
  const { client } = await watching({ direct: false });
  await offer(client, DIRECT.video);
  const seen = await client.fence();
  expect(seen.some((msg) => msg.t === "rtc")).toBe(false);
  const last = seen.findLast((msg) => msg.t === "frame")?.seq ?? -1;
  await client.through((msg) => msg.t === "frame" && msg.seq > last);
});

test("an offer that is no offer is ignored and the connection stays up", async () => {
  const { client } = await watching();
  client.send({ t: "rtc", sdp: "not sdp" });
  client.send({ t: "ping", id: 3 });
  expect((await client.next("pong")).id).toBe(3);
});
