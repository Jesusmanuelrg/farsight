// A pair of glasses for the tests: a real WebSocket to the bridge under test, with the fake helper behind it.
import { join } from "node:path";
import { FRAME_HEADER_BYTES, type ClientMsg, type ServerMsg } from "../../shared/protocol.ts";
import { frameView, type Crop, type Point } from "../../shared/view.ts";
import { startBridge, type BridgeOptions } from "../src/bridge.ts";

export const KEY = "test-key";
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(ok: () => unknown, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await ok()) && Date.now() < deadline) await sleep(10);
  return Boolean(await ok());
}

// What a test started. Each test file runs them with afterEach(cleanUp).
let cleanup: (() => unknown)[] = [];
export const later = (fn: () => unknown) => void cleanup.push(fn);
export async function cleanUp() {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
}

export function bridgeWithFakeHelper(extra: Partial<BridgeOptions> = {}) {
  const logs: string[] = [];
  const bridge = startBridge({
    port: 0,
    helper: join(import.meta.dir, "..", "dev", "fake-helper.ts"),
    accessKey: KEY,
    log: (line) => logs.push(line),
    ...extra,
  });
  later(() => bridge.stop());
  return { bridge, port: bridge.port, logs };
}

export async function hello(port: number, h264 = true) {
  const client = await TestClient.connect(port);
  later(() => client.close());
  client.send({ t: "hello", h264 });
  return client;
}

// A bridge with one client that said hello.
export async function watching(extra: Partial<BridgeOptions> = {}) {
  const started = bridgeWithFakeHelper(extra);
  return { ...started, client: await hello(started.port) };
}

type Frame = { kind: number; captureMs: number; seq: number; bytes: number; crop: Crop; cursor: Point | null };
export type Received = ServerMsg | ({ t: "frame" } & Frame);

export class TestClient {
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
          ...frameView(view),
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
  async next<T extends Received["t"]>(t: T, timeoutMs = 5000) {
    return (await this.through((msg) => msg.t === t, timeoutMs)).at(-1) as Extract<Received, { t: T }>;
  }

  // Every message up to and including the first one that matches, in arrival order.
  async through(matches: (msg: Received) => boolean, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    const seen: Received[] = [];
    for (;;) {
      while (this.inbox.length) {
        seen.push(this.inbox.shift()!);
        if (matches(seen.at(-1)!)) return seen;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no matching message within ${timeoutMs} ms, got ${JSON.stringify(seen)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.wake = () => (clearTimeout(timer), resolve());
      });
    }
  }

  // Everything the bridge sent before it answered a ping sent now.
  async fence() {
    const id = Math.random();
    this.send({ t: "ping", id });
    return (await this.through((msg) => msg.t === "pong" && msg.id === id)).slice(0, -1);
  }

  close() {
    this.ws.close();
  }
}
