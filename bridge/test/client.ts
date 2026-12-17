// A pair of glasses for the tests: a real WebSocket to the bridge under test.
import { FRAME_HEADER_BYTES, type ClientMsg, type ServerMsg } from "../../shared/protocol.ts";
import { frameView, type Crop, type Point } from "../../shared/view.ts";

export const KEY = "test-key";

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

  peekAll() {
    return [...this.inbox];
  }

  close() {
    this.ws.close();
  }
}
