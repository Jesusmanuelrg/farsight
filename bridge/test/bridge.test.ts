import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BITRATE, FRAME_DELTA, FRAME_KEY, HELPER_EXIT_BUSY, VIDEO, VIEW } from "../../shared/protocol.ts";
import { HELPER_BUSY, NO_VIRTUAL_MIC, STOP_NEEDS_ACCESSIBILITY, VOICE_FAILED } from "../src/bridge.ts";
import { bridgeWithFakeHelper, cleanUp, hello, KEY, later, sleep, TestClient, until, watching } from "./client.ts";

afterEach(cleanUp);

// What the operating system says: the fake helper processes this test process has started.
// Not spawnSync: with it, the bridge under test stopped receiving helper output in about one run in four.
async function helperPids() {
  const found = Bun.spawn(["pgrep", "-P", String(process.pid), "-f", "fake-helper.ts"], { stdout: "pipe" });
  return (await new Response(found.stdout).text()).split("\n").filter(Boolean).map(Number);
}

test("serves the page, and the shared modules as JavaScript that imports its neighbour by the name the bridge serves", async () => {
  const { port } = bridgeWithFakeHelper();
  expect((await fetch(`http://localhost:${port}/`)).headers.get("content-type")).toContain("text/html");
  const view = await fetch(`http://localhost:${port}/view.js`);
  const js = await view.text();
  expect(js).toContain('from "./protocol.js"');
  expect(js).not.toContain("export type");
  expect((await fetch(`http://localhost:${port}/package.json`)).status).toBe(404);

  // A browser that has the file is told so, and it is not sent again.
  const again = await fetch(`http://localhost:${port}/view.js`, { headers: { "if-none-match": view.headers.get("etag")! } });
  expect([again.status, await again.text()]).toEqual([304, ""]);
});

test("a client that cannot decode H.264 gets status but no video", async () => {
  const { port, client: decoding } = await watching();
  const client = await hello(port, false);
  expect((await client.next("status")).displayCount).toBe(2);
  await decoding.next("frame");
  await decoding.next("frame");
  expect(await client.fence()).toEqual([]);
});

test("stop without Accessibility returns the error notice", async () => {
  const { client } = await watching();
  expect((await client.next("status")).accessibility).toBe(false);
  client.send({ t: "cmd", name: "stop" });
  expect(await client.next("notice")).toEqual({ t: "notice", level: "error", text: STOP_NEEDS_ACCESSIBILITY });
});

test("stop with Accessibility is forwarded and returns an info notice", async () => {
  const { client, logs } = await watching({ helperEnv: { FAKE_ACCESSIBILITY: "1" } });
  expect((await client.next("status")).accessibility).toBe(true);
  client.send({ t: "cmd", name: "stop" });
  expect((await client.next("notice")).level).toBe("info");
  expect(await until(() => logs.includes("helper: skydive stop"))).toBe(true);
});

test("an invalid message is ignored, and a ping is answered with the bridge's clock", async () => {
  const { client } = await watching();
  client.sendRaw("not json");
  const before = Date.now();
  client.send({ t: "ping", id: 1 });
  const pong = await client.next("pong");
  expect(pong.id).toBe(1);
  expect(Math.abs(pong.serverNow - before)).toBeLessThan(1000);
});

const bitrates = (logs: string[], from = "bitrate ") => logs.filter((line) => line.startsWith(from)).map((line) => Number(line.slice(from.length)));
const lowered = (bitrate: number) => Math.max(BITRATE.floor, Math.round(bitrate * BITRATE.down));

test("a helper crash produces an error notice, and the next helper is told the bitrate of the moment and starts with a key frame", async () => {
  const { client, logs } = await watching({ bitrate: 1_500_000 });
  await client.next("frame");
  client.send({ t: "behind" });
  await client.next("held");
  client.send({ t: "caught" });
  expect(await until(() => logs.includes(`helper: bitrate ${lowered(1_500_000)}`))).toBe(true);
  const [pid] = await helperPids();
  process.kill(pid!, "SIGKILL");

  expect((await client.next("notice")).level).toBe("error");
  // Frames the dead helper sent before the notice are gone from the inbox, so the next frame is from the new one.
  expect((await client.next("status", 10_000)).displayCount).toBe(2);
  expect((await client.next("frame", 10_000)).kind).toBe(FRAME_KEY);
  expect(await helperPids()).not.toContain(pid);
  expect(bitrates(logs, "helper: bitrate ")).toEqual([1_500_000, lowered(1_500_000), lowered(1_500_000)]);
});

test("garbage on the helper's output kills it, and a restart is on its way", async () => {
  const { client, logs } = await watching({ helperEnv: { FAKE_GARBAGE: "1" } });
  expect(await client.next("notice")).toEqual({ t: "notice", level: "error", text: "Mac helper stopped. Restarting" });
  expect(logs.some((line) => line.startsWith("helper stream is broken"))).toBe(true);
  expect(logs.some((line) => line.startsWith("restarting helper in"))).toBe(true);
  expect(await helperPids()).toEqual([]);
});

test("a missing helper binary gives clients a notice instead of crashing the bridge", async () => {
  const { client } = await watching({ helper: "/nonexistent/mac-helper" });
  // The hello asks for the helper, which cannot start.
  expect(await client.next("notice")).toEqual({ t: "notice", level: "error", text: "Mac helper stopped. Restarting" });
  client.send({ t: "cmd", name: "zoom.in" });
  expect(await client.next("notice")).toEqual({ t: "notice", level: "error", text: "Mac helper is not ready" });
});

test("a stalled client is cut off and resumes from a key frame", async () => {
  const { port, logs } = bridgeWithFakeHelper({ helperEnv: { FAKE_BITRATE: "16000000" } });
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "stalled-client.ts"), `ws://localhost:${port}/ws?k=${KEY}`], {
    stdout: "pipe",
  });
  later(() => child.kill("SIGKILL"));
  let printed = "";
  void (async () => {
    for await (const chunk of child.stdout) printed += Buffer.from(chunk).toString();
  })();
  const frames = () =>
    printed
      .slice(0, printed.lastIndexOf("\n"))
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ").map(Number) as [number, number]);
  const afterGap = () => frames().filter(([seq], i, all) => i > 0 && seq !== all[i - 1]![0] + 1);

  expect(await until(() => frames().length > 0)).toBe(true);
  process.kill(child.pid, "SIGSTOP");
  expect(await until(() => logs.some((line) => line.includes("is slow")), 20_000)).toBe(true);
  process.kill(child.pid, "SIGCONT");
  // The fake helper makes a key frame only when the bridge asks for one.
  expect(await until(() => afterGap().length > 0 && frames().at(-1)![0] > afterGap().at(-1)![0] + 5, 10_000)).toBe(true);
  expect(afterGap().every(([, kind]) => kind === FRAME_KEY)).toBe(true);
}, 40_000);

test("no helper runs until a client says hello, and that client gets status and a key frame", async () => {
  const { port } = bridgeWithFakeHelper();
  const client = await TestClient.connect(port);
  later(() => client.close());
  expect(await client.fence()).toEqual([]);
  expect(await helperPids()).toEqual([]);

  client.send({ t: "hello", h264: true });
  expect((await client.next("status")).displayCount).toBe(2);
  const first = await client.next("frame");
  expect(first.kind).toBe(FRAME_KEY);
  expect(first.bytes).toBeGreaterThan(0);
  expect(Math.abs(first.captureMs - Date.now())).toBeLessThan(2000);
  const second = await client.next("frame");
  expect(second.kind).toBe(FRAME_DELTA);
  expect(second.seq).toBe(first.seq + 1);
  expect(await helperPids()).toHaveLength(1);
});

test("the helper stops after the grace period once the last client leaves", async () => {
  const { port, client: watcher } = await watching({ helperGraceMs: 300 });
  const other = await hello(port);
  await watcher.next("frame");
  await other.next("frame");
  const [pid] = await helperPids();
  expect(pid).toBeGreaterThan(0);

  other.close();
  await sleep(450);
  expect(await helperPids()).toEqual([pid!]); // one client still watches

  watcher.close();
  expect(await helperPids()).toEqual([pid!]); // inside the grace period
  expect(await until(async () => (await helperPids()).length === 0)).toBe(true);

  const late = await hello(port);
  expect((await late.next("status")).displayCount).toBe(2);
  expect((await late.next("frame")).kind).toBe(FRAME_KEY);
  expect(await helperPids()).toHaveLength(1);
});

test("a reconnect inside the grace period keeps the same helper, and it is asked for a key frame", async () => {
  const { port, client: first } = await watching({ helperGraceMs: 300 });
  await first.next("frame");
  const pids = await helperPids();
  first.close();

  const second = await hello(port);
  expect((await second.next("status")).displayCount).toBe(2);
  expect((await second.next("frame")).kind).toBe(FRAME_KEY);
  await sleep(450);
  expect(await helperPids()).toEqual(pids);
});

test("on a still screen every hello gets a key frame, also one that comes right after another", async () => {
  const { port, client } = await watching({ keyFrameGapMs: 50, helperEnv: { FAKE_STILL: "1" } });
  expect((await client.next("frame")).kind).toBe(FRAME_KEY);
  // No frame comes by itself, so nothing but the hello can have asked.
  expect((await (await hello(port)).next("frame")).kind).toBe(FRAME_KEY);
  expect((await (await hello(port)).next("frame")).kind).toBe(FRAME_KEY);
});

test("a helper that ignores SIGTERM is killed, so a hello while it is stopping gets a new one and the bridge can stop", async () => {
  const { bridge, port, logs, client } = await watching({ helperGraceMs: 50, helperKillMs: 150, helperEnv: { FAKE_DEAF: "1" } });
  await client.next("frame");
  const pids = await helperPids();
  client.close();
  expect(await until(() => logs.some((line) => line.includes("stopping the helper")))).toBe(true);

  const second = await hello(port);
  expect((await second.next("frame")).kind).toBe(FRAME_KEY);
  expect(logs.flatMap((line) => line.match(/^helper (started|exited)/)?.[1] ?? [])).toEqual(["started", "exited", "started"]);
  expect(await helperPids()).not.toEqual(pids);
  await bridge.stop();
  expect(await helperPids()).toEqual([]);
});

test("a client that says it is behind gets no video until it says it has caught up, then a key frame", async () => {
  const { port, client } = await watching({ keyFrameGapMs: 50 });
  const other = await hello(port);
  await client.next("frame");
  client.send({ t: "behind" });
  await client.next("held");
  // Held came after the last frame. The other client is not held up.
  const { seq } = await other.next("frame");
  await other.through((msg) => msg.t === "frame" && msg.seq > seq + 5);
  expect(await client.fence()).toEqual([]);

  client.send({ t: "caught" });
  expect(await client.next("frame")).toMatchObject({ kind: FRAME_KEY });
  expect((await client.next("frame")).kind).toBe(FRAME_DELTA);
});

test("every behind lowers the bitrate, down to the floor and no further", async () => {
  const { client, logs } = await watching();
  const steps = [lowered(VIDEO.bitrate)];
  while (steps.at(-1)! > BITRATE.floor) steps.push(lowered(steps.at(-1)!));
  for (let i = 0; i < steps.length + 2; i++) {
    client.send({ t: "behind" });
    await client.next("held");
    client.send({ t: "caught" });
  }
  expect(bitrates(logs)).toEqual(steps);
  expect(await until(() => logs.includes(`helper: bitrate ${BITRATE.floor}`))).toBe(true);
  await client.fence();
  expect(bitrates(logs, "helper: bitrate ")).toEqual([VIDEO.bitrate, ...steps]);
});

test("quiet time raises the bitrate back to the configured one and no further", async () => {
  const { client, logs } = await watching({ bitrate: 400_000, quietMs: 40 });
  client.send({ t: "behind" });
  await client.next("held");
  expect(await until(() => bitrates(logs, "helper: bitrate ").length === 5)).toBe(true);
  await sleep(150);
  expect(bitrates(logs)).toEqual([280_000, 322_000, 370_300, 400_000]);
  expect(bitrates(logs, "helper: bitrate ")).toEqual([400_000, 280_000, 322_000, 370_300, 400_000]);
});

test("a helper that dies with nobody watching is not restarted", async () => {
  const { client, logs } = await watching({ helperGraceMs: 5000 });
  await client.next("frame");
  const [pid] = await helperPids();
  client.close();
  expect(await until(() => logs.includes("client 1 disconnected"))).toBe(true);
  process.kill(pid!, "SIGKILL");
  expect(await until(() => logs.some((line) => line.startsWith("helper exited")))).toBe(true);
  // A restart is decided, and logged, the moment the exit is seen.
  expect(logs.some((line) => line.startsWith("restarting helper"))).toBe(false);
});

test("commands sent back to back all take effect, in order", async () => {
  const { client } = await watching();
  expect((await client.next("status")).view).toEqual({ display: 0, zoom: "normal" });

  for (const name of ["display.next", "zoom.in", "zoom.out", "zoom.out", "display.prev"] as const) client.send({ t: "cmd", name });
  const views = [];
  for (let i = 0; i < 5; i++) views.push((await client.next("status")).view);
  expect(views).toEqual([
    { display: 1, zoom: "normal" },
    { display: 1, zoom: "close" },
    { display: 1, zoom: "normal" },
    { display: 1, zoom: "wide" },
    { display: 0, zoom: "wide" },
  ]);
});

test("each frame says which crop it shows, and a pan and a zoom reach the helper", async () => {
  const { client, logs } = await watching();
  expect((await client.next("status")).displaySize).toEqual({ width: 1200, height: 800 });
  const first = await client.next("frame");
  expect(first.crop).toEqual({ x: 300, y: 100, width: 600, height: 600 });
  expect(first.cursor).toEqual({ x: 600, y: 400 });

  client.send({ t: "zoom", by: 1000 });
  client.send({ t: "pan", dx: 0.5, dy: 0 });
  const moved = await client.through((msg) => msg.t === "frame" && msg.crop.x === 600);
  expect(moved.at(-1)).toMatchObject({ crop: { x: 600, y: 100, width: 600, height: 600 } });
  expect(logs).toContain(`helper: zoom ${VIEW.maxZoomBy}`);
});

test("a helper that finds another one capturing is not restarted, and the client gets a notice", async () => {
  const { client, logs } = await watching({ helperEnv: { FAKE_BUSY: "1" } });
  expect(await client.next("notice")).toEqual({ t: "notice", level: "error", text: HELPER_BUSY });
  // A restart is decided, and logged, before the notice is sent.
  expect(logs.filter((line) => line.startsWith("helper exited"))).toEqual([`helper exited with code ${HELPER_EXIT_BUSY}`]);
  expect(logs.some((line) => line.startsWith("restarting helper"))).toBe(false);
  expect(await client.fence()).toEqual([]);

  // The next hello tries again.
  client.send({ t: "hello", h264: true });
  expect((await client.next("notice")).text).toBe(HELPER_BUSY);
});

test("a socket without the right key is refused and the page still loads", async () => {
  const { port } = bridgeWithFakeHelper({ accessKey: "right-key" });
  const base = `localhost:${port}`;
  const upgrade = { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } };

  expect((await fetch(`http://${base}/ws`, upgrade)).status).toBe(403);
  expect((await fetch(`http://${base}/ws?k=wrong-key`, upgrade)).status).toBe(403);
  expect((await fetch(`http://${base}/?k=wrong-key`)).status).toBe(200);

  const ws = new WebSocket(`ws://${base}/ws?k=right-key`);
  ws.binaryType = "arraybuffer";
  later(() => ws.close());
  const firstFrame = new Promise<number>((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify({ t: "hello", h264: true }));
    ws.onmessage = (event) => typeof event.data !== "string" && resolve(new DataView(event.data).getUint8(0));
    ws.onerror = () => reject(new Error("WebSocket failed"));
  });
  expect(await firstFrame).toBe(FRAME_KEY);
});

const FAKE_PLAYER = join(import.meta.dir, "..", "dev", "fake-player.ts");
function fakePlayer() {
  const heard = join(mkdtempSync(join(tmpdir(), "talk-")), "heard.bin");
  return { heard, player: ["bun", FAKE_PLAYER, heard] };
}
async function fileBytes(path: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() > deadline) throw new Error(`the player never finished writing ${path}`);
    await sleep(20);
  }
  return [...new Uint8Array(await Bun.file(path).arrayBuffer())];
}

test("a talk reaches the voice player whole and in order, and audio outside a talk does not", async () => {
  const { heard, player } = fakePlayer();
  const { client } = await watching({ player, playerDrainMs: 50 });

  client.sendBytes(new Uint8Array([9, 9, 9]));
  client.send({ t: "talk", on: true });
  expect((await client.next("talk")).on).toBe(true);
  client.sendBytes(new Uint8Array([1, 2, 3]));
  client.sendBytes(new Uint8Array([4, 5]));
  client.send({ t: "talk", on: false });
  expect((await client.next("talk")).on).toBe(false);
  client.sendBytes(new Uint8Array([8, 8]));

  expect(await fileBytes(heard)).toEqual([1, 2, 3, 4, 5]);
});

test("a talk ends when its client disconnects", async () => {
  const { heard, player } = fakePlayer();
  const { client } = await watching({ player, playerDrainMs: 50 });

  client.send({ t: "talk", on: true });
  await client.next("talk");
  client.sendBytes(new Uint8Array([7]));
  client.close();

  expect(await fileBytes(heard)).toEqual([7]);
});

test("without a virtual microphone a talk is refused: the page is told it is off, with a notice", async () => {
  const { client } = await watching();

  client.send({ t: "talk", on: true });
  expect((await client.next("talk")).on).toBe(false);
  expect((await client.next("notice")).text).toBe(NO_VIRTUAL_MIC);
});

test("a voice player that dies during a talk turns the talk off with a notice", async () => {
  const { client } = await watching({ player: ["sh", "-c", "sleep 0.1; exit 3"] });
  await client.next("status");

  client.send({ t: "talk", on: true });
  expect((await client.next("talk")).on).toBe(true);
  expect((await client.next("status")).skydive).toBe("voice");
  expect((await client.next("talk")).on).toBe(false);
  expect((await client.next("notice")).text).toBe(VOICE_FAILED);
  // Skydive must not be left listening to a microphone that nobody feeds.
  await client.through((msg) => msg.t === "status" && msg.skydive === "idle");
});

test("a talk opens Skydive's voice session and closes it after the voice has played", async () => {
  const { heard, player } = fakePlayer();
  const { client } = await watching({ player, playerDrainMs: 50 });
  expect((await client.next("status")).skydive).toBe("idle");

  client.send({ t: "talk", on: true });
  expect((await client.next("status")).skydive).toBe("voice");
  client.sendBytes(new Uint8Array([1]));
  client.send({ t: "talk", on: false });
  expect((await client.next("status")).skydive).toBe("idle");
  // The session closed only after the player had taken everything.
  expect(await Bun.file(heard).exists()).toBe(true);
});

test("a second client's talk ends the first one's", async () => {
  const { port, client: first } = await watching({ player: fakePlayer().player, playerDrainMs: 50 });
  const second = await hello(port);

  first.send({ t: "talk", on: true });
  expect((await first.next("talk")).on).toBe(true);
  second.send({ t: "talk", on: true });
  expect((await second.next("talk")).on).toBe(true);
  expect((await first.next("talk")).on).toBe(false);
});
