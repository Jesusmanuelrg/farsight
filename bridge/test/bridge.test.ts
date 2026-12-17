import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FRAME_DELTA, FRAME_HEADER_BYTES, FRAME_KEY, HELPER_EXIT_BUSY, type ClientMsg, type ServerMsg } from "../../shared/protocol.ts";
import { NO_VIRTUAL_MIC, startBridge, STOP_NEEDS_ACCESSIBILITY, VOICE_FAILED, type BridgeOptions } from "../src/bridge.ts";

const KEY = "test-key";
const FAKE_HELPER = join(import.meta.dir, "..", "dev", "fake-helper.ts");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Frame = { kind: number; captureMs: number; seq: number; bytes: number };
type Received = ServerMsg | ({ t: "frame" } & Frame);

class TestClient {
  private inbox: Received[] = [];
  private wake: (() => void) | null = null;
  private constructor(private ws: WebSocket) {
    ws.binaryType = "arraybuffer";
    ws.onmessage = (event) => {
      if (typeof event.data === "string") {
        this.inbox.push(JSON.parse(event.data));
      } else {
        const view = new DataView(event.data);
        this.inbox.push({
          t: "frame",
          kind: view.getUint8(0),
          captureMs: view.getFloat64(1, true),
          seq: view.getUint32(9, true),
          bytes: event.data.byteLength - FRAME_HEADER_BYTES,
        });
      }
      this.wake?.();
    };
  }

  static connect(port: number) {
    return new Promise<TestClient>((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${port}/ws?k=${KEY}`);
      const client = new TestClient(ws);
      ws.onopen = () => resolve(client);
      ws.onerror = () => reject(new Error("WebSocket failed"));
    });
  }

  send(msg: ClientMsg) {
    this.ws.send(JSON.stringify(msg));
  }

  sendRaw(text: string) {
    this.ws.send(text);
  }

  sendBytes(bytes: Uint8Array) {
    this.ws.send(bytes);
  }

  // Next message of the given type, in arrival order. Other types before it are dropped.
  async next<T extends Received["t"]>(t: T, timeoutMs = 5000): Promise<Extract<Received, { t: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (this.inbox.length) {
        const msg = this.inbox.shift()!;
        if (msg.t === t) return msg as Extract<Received, { t: T }>;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no ${t} message within ${timeoutMs} ms`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.wake = () => (clearTimeout(timer), resolve());
      });
    }
  }

  peekAll() {
    return [...this.inbox];
  }

  close() {
    this.ws.close();
  }
}

// What the operating system says: the fake helper processes this test process has started.
// Not spawnSync: with it, the bridge under test stopped receiving helper output in about one run in four.
async function helperPids() {
  const found = Bun.spawn(["pgrep", "-P", String(process.pid), "-f", "fake-helper.ts"], { stdout: "pipe" });
  return (await new Response(found.stdout).text()).split("\n").filter(Boolean).map(Number);
}

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

function bridgeWithFakeHelper(extra: Partial<BridgeOptions> = {}) {
  const bridge = startBridge({ port: 0, helper: FAKE_HELPER, accessKey: KEY, log: () => {}, ...extra });
  cleanup.push(() => bridge.stop());
  return bridge;
}

async function helloClient(port: number) {
  const client = await TestClient.connect(port);
  cleanup.push(() => client.close());
  client.send({ t: "hello", h264: true });
  return client;
}

test("serves the glasses page and the shared protocol module", async () => {
  const bridge = bridgeWithFakeHelper();
  const page = await fetch(`http://localhost:${bridge.port}/`);
  expect(page.headers.get("content-type")).toContain("text/html");
  const protocol = await (await fetch(`http://localhost:${bridge.port}/protocol.js`)).text();
  expect(protocol).toContain("KEYMAP");
  expect(protocol).not.toContain("export type");
  expect((await fetch(`http://localhost:${bridge.port}/package.json`)).status).toBe(404);
});

test("a client that cannot decode H.264 gets status but no video", async () => {
  const bridge = bridgeWithFakeHelper();
  const client = await TestClient.connect(bridge.port);
  cleanup.push(() => client.close());
  client.send({ t: "hello", h264: false });
  expect((await client.next("status")).displayCount).toBe(2);
  await sleep(1200);
  expect(client.peekAll().filter((msg) => msg.t === "frame")).toEqual([]);
});

test("display.next and display.prev wrap around the display count", async () => {
  const bridge = bridgeWithFakeHelper();
  const client = await helloClient(bridge.port);
  const initial = await client.next("status");
  expect(initial.view.display).toBe(0);
  expect(initial.displayCount).toBe(2);

  client.send({ t: "cmd", name: "display.next" });
  expect((await client.next("status")).view.display).toBe(1);
  client.send({ t: "cmd", name: "display.next" });
  expect((await client.next("status")).view.display).toBe(0);
  client.send({ t: "cmd", name: "display.prev" });
  expect((await client.next("status")).view.display).toBe(1);
});

test("zoom steps through wide, normal, close and stops at both ends", async () => {
  const bridge = bridgeWithFakeHelper();
  const client = await helloClient(bridge.port);
  expect((await client.next("status")).view.zoom).toBe("normal");

  const zoomAfter = async (name: "zoom.in" | "zoom.out") => {
    client.send({ t: "cmd", name });
    return (await client.next("status")).view.zoom;
  };
  expect(await zoomAfter("zoom.in")).toBe("close");
  expect(await zoomAfter("zoom.in")).toBe("close");
  expect(await zoomAfter("zoom.out")).toBe("normal");
  expect(await zoomAfter("zoom.out")).toBe("wide");
  expect(await zoomAfter("zoom.out")).toBe("wide");
  expect(await zoomAfter("zoom.in")).toBe("normal");
});

test("stop without Accessibility returns the error notice", async () => {
  const bridge = bridgeWithFakeHelper();
  const client = await helloClient(bridge.port);
  expect((await client.next("status")).accessibility).toBe(false);
  client.send({ t: "cmd", name: "stop" });
  expect(await client.next("notice")).toEqual({ t: "notice", level: "error", text: STOP_NEEDS_ACCESSIBILITY });
});

test("stop with Accessibility is forwarded and returns an info notice", async () => {
  const logs: string[] = [];
  const bridge = bridgeWithFakeHelper({ helperEnv: { FAKE_ACCESSIBILITY: "1" }, log: (line) => logs.push(line) });
  const client = await helloClient(bridge.port);
  expect((await client.next("status")).accessibility).toBe(true);
  client.send({ t: "cmd", name: "stop" });
  expect((await client.next("notice")).level).toBe("info");
  client.send({ t: "ping", id: 7 });
  expect((await client.next("pong")).id).toBe(7);
  await sleep(200);
  expect(logs).toContain("helper: skydive stop");
});

test("invalid client messages are ignored and the connection stays up", async () => {
  const bridge = bridgeWithFakeHelper();
  const client = await helloClient(bridge.port);
  await client.next("status");
  for (const junk of ["not json", '{"t":"cmd","name":"rm -rf"}', '{"t":"ping"}', "null"]) client.sendRaw(junk);
  const before = Date.now();
  client.send({ t: "ping", id: 1 });
  const pong = await client.next("pong");
  expect(pong.id).toBe(1);
  expect(Math.abs(pong.serverNow - before)).toBeLessThan(1000);
});

test("a helper crash produces an error notice and video resumes with a key frame", async () => {
  const bridge = bridgeWithFakeHelper();
  const client = await helloClient(bridge.port);
  await client.next("frame");
  const pid = bridge.helperPid()!;
  process.kill(pid, "SIGKILL");

  expect((await client.next("notice")).level).toBe("error");
  // Frames the dead helper sent before the notice are gone from the inbox, so the next frame is from the new one.
  expect((await client.next("status", 10_000)).displayCount).toBe(2);
  const resumed = await client.next("frame", 10_000);
  expect(resumed.kind).toBe(FRAME_KEY);
  expect(bridge.helperPid()).not.toBe(pid);
});

test("a missing helper binary gives clients a notice instead of crashing the bridge", async () => {
  const bridge = bridgeWithFakeHelper({ helper: "/nonexistent/mac-helper" });
  const client = await helloClient(bridge.port);
  // The hello asks for the helper, which cannot start.
  expect(await client.next("notice")).toEqual({ t: "notice", level: "error", text: "Mac helper stopped. Restarting" });
  client.send({ t: "cmd", name: "zoom.in" });
  expect(await client.next("notice")).toEqual({ t: "notice", level: "error", text: "Mac helper is not ready" });
});

test("a stalled client is cut off and resumes from a key frame", async () => {
  const logs: string[] = [];
  const bridge = bridgeWithFakeHelper({ helperEnv: { FAKE_BITRATE: "4000000" }, log: (line) => logs.push(line) });
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "stalled-client.ts"), `ws://localhost:${bridge.port}/ws?k=${KEY}`], {
    stdout: "pipe",
  });
  cleanup.push(() => child.kill("SIGKILL"));
  await sleep(1500);
  process.kill(child.pid, "SIGSTOP");
  const deadline = Date.now() + 20_000;
  while (!logs.some((line) => line.includes("is slow")) && Date.now() < deadline) await sleep(100);
  expect(logs.some((line) => line.includes("is slow"))).toBe(true);
  await sleep(500);
  process.kill(child.pid, "SIGCONT");
  await sleep(3000);
  child.kill("SIGKILL");

  const frames = (await new Response(child.stdout).text())
    .trim()
    .split("\n")
    .map((line) => line.split(" ").map(Number) as [number, number]);
  const afterGap = frames.filter(([seq], i) => i > 0 && seq !== frames[i - 1]![0] + 1);
  expect(afterGap.length).toBeGreaterThan(0);
  expect(afterGap.every(([, kind]) => kind === FRAME_KEY)).toBe(true);
  expect(frames.at(-1)![0]).toBeGreaterThan(afterGap.at(-1)![0] + 30);
}, 40_000);

test("no helper runs until a client says hello, and that client gets status and a key frame", async () => {
  const bridge = bridgeWithFakeHelper();
  const client = await TestClient.connect(bridge.port);
  cleanup.push(() => client.close());
  await sleep(700);
  expect(await helperPids()).toEqual([]);
  expect(client.peekAll()).toEqual([]);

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
  const bridge = bridgeWithFakeHelper({ helperGraceMs: 1000 });
  const watcher = await helloClient(bridge.port);
  const other = await helloClient(bridge.port);
  await watcher.next("frame");
  await other.next("frame");
  const [pid] = await helperPids();
  expect(pid).toBeGreaterThan(0);

  other.close();
  await sleep(1500);
  expect(await helperPids()).toEqual([pid!]); // one client still watches

  watcher.close();
  await sleep(500);
  expect(await helperPids()).toEqual([pid!]); // inside the grace period
  await sleep(1000);
  expect(await helperPids()).toEqual([]);

  const late = await helloClient(bridge.port);
  expect((await late.next("status")).displayCount).toBe(2);
  expect((await late.next("frame")).kind).toBe(FRAME_KEY);
  expect(await helperPids()).toHaveLength(1);
});

test("a reconnect inside the grace period keeps the same helper", async () => {
  const bridge = bridgeWithFakeHelper({ helperGraceMs: 1000 });
  const first = await helloClient(bridge.port);
  await first.next("frame");
  const pids = await helperPids();
  first.close();
  await sleep(400);

  const second = await helloClient(bridge.port);
  expect((await second.next("status")).displayCount).toBe(2);
  expect((await second.next("frame")).kind).toBe(FRAME_KEY);
  await sleep(1200);
  expect(await helperPids()).toEqual(pids);
});

test("a helper that dies with nobody watching is not restarted", async () => {
  const bridge = bridgeWithFakeHelper({ helperGraceMs: 1000 });
  const client = await helloClient(bridge.port);
  await client.next("frame");
  const [pid] = await helperPids();
  client.close();
  await sleep(200);
  process.kill(pid!, "SIGKILL");
  await sleep(1200);
  expect(await helperPids()).toEqual([]);
});

test("commands sent back to back all take effect, in order", async () => {
  const bridge = bridgeWithFakeHelper();
  const client = await helloClient(bridge.port);
  expect((await client.next("status")).view).toEqual({ display: 0, zoom: "normal" });

  client.send({ t: "cmd", name: "display.next" });
  client.send({ t: "cmd", name: "zoom.in" });
  expect((await client.next("status")).view).toEqual({ display: 1, zoom: "normal" });
  expect((await client.next("status")).view).toEqual({ display: 1, zoom: "close" });

  for (const name of ["zoom.out", "zoom.out", "display.prev", "zoom.in"] as const) client.send({ t: "cmd", name });
  const views = [];
  for (let i = 0; i < 4; i++) views.push((await client.next("status")).view);
  expect(views).toEqual([
    { display: 1, zoom: "normal" },
    { display: 1, zoom: "wide" },
    { display: 0, zoom: "wide" },
    { display: 0, zoom: "normal" },
  ]);
});

test("a helper that finds another one capturing is not restarted, and the client gets a notice", async () => {
  const logs: string[] = [];
  const bridge = bridgeWithFakeHelper({ helperEnv: { FAKE_BUSY: "1" }, log: (line) => logs.push(line) });
  const client = await helloClient(bridge.port);
  const notice = await client.next("notice");
  expect(notice.level).toBe("error");
  expect(notice.text).toContain("already capturing");

  await sleep(1500);
  expect(client.peekAll()).toEqual([]);
  expect(logs.filter((line) => line.startsWith("helper exited"))).toEqual([`helper exited with code ${HELPER_EXIT_BUSY}`]);
  expect(await helperPids()).toEqual([]);

  // The next hello tries again.
  client.send({ t: "hello", h264: true });
  expect((await client.next("notice")).text).toContain("already capturing");
});

test("a socket without the right key is refused and the page still loads", async () => {
  const bridge = bridgeWithFakeHelper({ accessKey: "right-key" });
  const base = `localhost:${bridge.port}`;
  const upgrade = { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } };

  expect((await fetch(`http://${base}/ws`, upgrade)).status).toBe(403);
  expect((await fetch(`http://${base}/ws?k=wrong-key`, upgrade)).status).toBe(403);
  expect((await fetch(`http://${base}/?k=wrong-key`)).status).toBe(200);

  const ws = new WebSocket(`ws://${base}/ws?k=right-key`);
  ws.binaryType = "arraybuffer";
  cleanup.push(() => ws.close());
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
  const bridge = bridgeWithFakeHelper({ player });
  const client = await helloClient(bridge.port);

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
  const bridge = bridgeWithFakeHelper({ player });
  const client = await helloClient(bridge.port);

  client.send({ t: "talk", on: true });
  await client.next("talk");
  client.sendBytes(new Uint8Array([7]));
  await sleep(100);
  client.close();

  expect(await fileBytes(heard)).toEqual([7]);
});

test("without a virtual microphone a talk is refused with a notice", async () => {
  const bridge = bridgeWithFakeHelper();
  const client = await helloClient(bridge.port);

  client.send({ t: "talk", on: true });
  expect((await client.next("notice")).text).toBe(NO_VIRTUAL_MIC);
});

test("a voice player that dies during a talk turns the talk off with a notice", async () => {
  const bridge = bridgeWithFakeHelper({ player: ["sh", "-c", "sleep 0.3; exit 3"] });
  const client = await helloClient(bridge.port);
  await client.next("status");

  client.send({ t: "talk", on: true });
  expect((await client.next("talk")).on).toBe(true);
  expect((await client.next("status")).skydive).toBe("voice");
  expect((await client.next("talk")).on).toBe(false);
  expect((await client.next("notice")).text).toBe(VOICE_FAILED);
  // Skydive must not be left listening to a microphone that nobody feeds.
  client.send({ t: "ping", id: 1 });
  await client.next("pong");
  await sleep(200);
  expect(client.peekAll().filter((msg) => msg.t === "status").at(-1)).toMatchObject({ skydive: "idle" });
});

test("a talk opens Skydive's voice session and closes it after the voice has played", async () => {
  const { heard, player } = fakePlayer();
  const bridge = bridgeWithFakeHelper({ player, playerDrainMs: 50 });
  const client = await helloClient(bridge.port);
  expect((await client.next("status")).skydive).toBe("idle");

  client.send({ t: "talk", on: true });
  expect((await client.next("status")).skydive).toBe("voice");
  client.sendBytes(new Uint8Array([1]));
  client.send({ t: "talk", on: false });
  expect((await client.next("status")).skydive).toBe("idle");
  // The session closed only after the player had taken everything.
  expect(await Bun.file(heard).exists()).toBe(true);
});

test("a drag reaches the helper as a pan, limited to one view per message", async () => {
  const logs: string[] = [];
  const bridge = bridgeWithFakeHelper({ log: (line) => logs.push(line) });
  const client = await helloClient(bridge.port);
  await client.next("status");

  client.send({ t: "pan", dx: 0.25, dy: -0.5 });
  client.send({ t: "pan", dx: 40, dy: 0 });
  client.send({ t: "ping", id: 1 });
  await client.next("pong");
  await sleep(200);

  expect(logs).toContain("helper: pan 0.25 -0.5");
  expect(logs).toContain("helper: pan 1 0");
});
