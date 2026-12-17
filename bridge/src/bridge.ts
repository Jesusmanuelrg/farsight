import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { Server, ServerWebSocket, Subprocess } from "bun";
import {
  BITRATE,
  FRAME_DELTA,
  FRAME_HEADER_BYTES,
  FRAME_KEY,
  FRAME_VIEW_AT,
  HELPER_EXIT_BUSY,
  TALK,
  VIDEO,
  type Command,
  type HelperCommand,
  type HelperStatus,
  type ServerMsg,
} from "../../shared/protocol.ts";
import { createDirect } from "./direct.ts";
import { createRecordParser, parseClientMsg, type HelperRecord } from "./parse.ts";

const APP_DIR = join(import.meta.dir, "..", "..");
const GLASSES_DIR = join(APP_DIR, "glasses");
// Served to the page with the types stripped.
const SHARED: Record<string, string> = { "/protocol.js": "protocol.ts", "/view.js": "view.ts" };
const STATIC: Record<string, string> = {
  "/": "index.html",
  "/style.css": "style.css",
  "/app.js": "app.js",
  "/screen.js": "screen.js",
  "/battery.js": "battery.js",
  "/gestures": "gestures.html", // shows which input events the glasses deliver
  "/probe": "probe.html", // reports what the glasses offer for a direct path, and what the tunnel carries
  "/direct.js": "direct.js",
};

const KEY_REQUEST_GAP_MS = 500;
const PROBE_MAX_BYTES = 2_000_000;
const LOG_MAX_BYTES = 4000;
const BACKOFF_MIN_MS = 250;
const BACKOFF_MAX_MS = 5000;
const STABLE_RUN_MS = 5000;
const GRACE_MS = 3000;
const KILL_MS = 2000;

export const STOP_NEEDS_ACCESSIBILITY = "Grant Accessibility to stop Skydive from here";
export const NO_VIRTUAL_MIC = "No virtual microphone on the Mac";
export const VOICE_FAILED = "The Mac could not play your voice";
export const HELPER_BUSY = "Another Mac helper is already capturing this Mac. Stop it, then reconnect";

export type BridgeOptions = {
  port: number;
  // Interface to listen on. Default: this Mac only, which is all a tunnel needs.
  hostname?: string;
  helper: string;
  helperEnv?: Record<string, string>;
  // A socket must carry it as ?k=. The socket is the only way to see the screen or send a command.
  accessKey: string;
  // Command that plays one talk, a WebM/Opus stream on its stdin, into the virtual microphone. Unset: no voice.
  player?: string[];
  // Bits per second of video. Default: VIDEO.bitrate. Small text gets sharp as fast as this allows.
  bitrate?: number;
  // Answer the glasses' offers for the direct path. Default: yes. Without it all video stays on the WebSocket.
  direct?: boolean;
  // The backstop for a client that does not say it is behind: with more than this in the bridge's own queue for
  // it, its video is held until the queue is short again. Default: one second of video. The kernel's buffers and
  // a tunnel's fill before that queue starts to, so a client that trips it is many seconds behind already.
  slowClientBytes?: number;
  // The player gets this long after the last chunk to play out what it has queued before its input closes.
  playerDrainMs?: number;
  // How long the helper keeps running after the last client left, so a reconnect does not restart capture.
  helperGraceMs?: number;
  // A helper told to stop has this long to leave before it is killed.
  helperKillMs?: number;
  // The least time between two requests for a key frame.
  keyFrameGapMs?: number;
  // A direct path whose queue stays over the limit this long is given up. Default: DIRECT.stalledMs.
  directStalledMs?: number;
  // How long no client may say behind before the bitrate goes up a step. Default: BITRATE.quietMs.
  quietMs?: number;
  log?: (line: string) => void;
};

// held: the client said it is behind and gets no video until it says it has caught up.
type Client = { id: number; h264: boolean; saidHello: boolean; needsKey: boolean; held: boolean };
type Socket = ServerWebSocket<Client>;
type Proc = Subprocess<"pipe", "pipe", "inherit">;

// The helper lifecycle. This is the only record of whether a helper exists and why.
// The helper runs only while a client that said hello is connected, plus the grace period.
type HelperState =
  | { at: "stopped" }
  | { at: "running"; proc: Proc; startedAt: number; status: HelperStatus | null } // status null: still starting
  | { at: "grace"; proc: Proc; startedAt: number; status: HelperStatus | null; timer: Timer } // nobody watches
  | { at: "stopping"; proc: Proc } // killed. The next start waits for the exit, which frees the capture guard
  | { at: "backoff"; timer: Timer } // died while watched, restart pending
  | { at: "blocked" } // another helper captures this Mac. The next hello tries again
  | { at: "closed" }; // the bridge was stopped

const wallClock = () => performance.timeOrigin + performance.now();

export function startBridge(options: BridgeOptions) {
  const log = options.log ?? ((line: string) => console.log(line));
  const slowClientBytes = options.slowClientBytes ?? (options.bitrate ?? VIDEO.bitrate) / 8;
  const graceMs = options.helperGraceMs ?? GRACE_MS;
  const keyFrameGapMs = options.keyFrameGapMs ?? KEY_REQUEST_GAP_MS;
  const quietMs = options.quietMs ?? BITRATE.quietMs;
  const targetBitrate = options.bitrate ?? VIDEO.bitrate;
  const helperCmd = options.helper.endsWith(".ts") ? [process.execPath, options.helper] : [options.helper];
  const clients = new Set<Socket>();

  let helper: HelperState = { at: "stopped" };
  let seq = 0;
  let lastKeyRequestAt = -Infinity;
  let keyTimer: Timer | undefined;
  let backoffMs = BACKOFF_MIN_MS;
  // One encoder serves every client, so the client on the slowest link sets it.
  let bitrate = targetBitrate;
  let quietTimer: Timer | undefined;

  const live = () => (helper.at === "running" || helper.at === "grace" ? helper : null);
  const watched = () => [...clients].some((ws) => ws.data.saidHello);

  const send = (ws: Socket, msg: ServerMsg) => void ws.send(JSON.stringify(msg));
  const broadcast = (msg: ServerMsg) => {
    const json = JSON.stringify(msg);
    for (const ws of clients) if (ws.data.saidHello) ws.send(json);
  };

  function tellHelper(command: HelperCommand) {
    const proc = live()?.proc;
    if (!proc) return;
    proc.stdin.write(JSON.stringify(command) + "\n");
    proc.stdin.flush();
  }

  function requestKeyFrame() {
    lastKeyRequestAt = performance.now();
    tellHelper({ keyframe: true });
  }

  // At most one request per gap. Inside the gap the question is put off to its end, because a still screen
  // brings no frame to ask again on. By then the key frame already asked for has usually served.
  function wantKeyFrame() {
    if (keyTimer) return;
    const wait = lastKeyRequestAt + keyFrameGapMs - performance.now();
    if (wait <= 0) return requestKeyFrame();
    keyTimer = setTimeout(() => {
      keyTimer = undefined;
      if ([...clients].some(({ data }) => data.saidHello && data.h264 && data.needsKey && !data.held)) requestKeyFrame();
    }, wait);
  }

  function setBitrate(next: number) {
    if (next === bitrate) return;
    bitrate = next;
    log(`bitrate ${bitrate}`);
    tellHelper({ bitrate });
  }

  // The quiet period starts over. At its end the bitrate goes up a step, and the next period starts.
  function quiet() {
    clearTimeout(quietTimer);
    quietTimer = undefined;
    if (bitrate >= targetBitrate || !watched()) return;
    quietTimer = setTimeout(() => {
      setBitrate(Math.min(targetBitrate, Math.round(bitrate * BITRATE.up)));
      quiet();
    }, quietMs);
  }

  function relayVideo(record: Extract<HelperRecord, { type: "video" }>) {
    const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + record.accessUnit.length);
    frame.writeUInt8(record.key ? FRAME_KEY : FRAME_DELTA, 0);
    frame.writeDoubleLE(record.captureMs, 1);
    frame.writeUInt32LE(seq, 9);
    frame.set(record.view, FRAME_VIEW_AT);
    frame.set(record.accessUnit, FRAME_HEADER_BYTES);
    seq = (seq + 1) >>> 0;

    let someoneNeedsKey = false;
    for (const ws of clients) {
      const client = ws.data;
      if (!client.saidHello || !client.h264 || client.held) continue;
      let channel = direct.video(client.id);
      if (channel && direct.stalled(client.id, channel.bufferedAmount > slowClientBytes)) channel = null;
      const queued = channel ? channel.bufferedAmount : ws.getBufferedAmount();
      if (!client.needsKey && queued > slowClientBytes) {
        client.needsKey = true;
        log(`client ${client.id} is slow, ${queued} bytes queued. Holding video until a key frame`);
      }
      if (client.needsKey) {
        if (queued > slowClientBytes) continue;
        if (!record.key) {
          someoneNeedsKey = true;
          continue;
        }
        client.needsKey = false;
      }
      if (channel) channel.send(frame);
      else ws.send(frame);
    }
    if (someoneNeedsKey) wantKeyFrame();
  }

  // Frames in flight on the path a client just left may arrive after frames on its new one. A key frame
  // starts the new path, and the glasses drop what is older than the newest frame they hold.
  const direct = createDirect({
    log,
    stalledMs: options.directStalledMs,
    changed(id) {
      const client = [...clients].find((ws) => ws.data.id === id)?.data;
      if (!client) return;
      client.needsKey = true;
      if (!client.held) requestKeyFrame();
    },
  });

  // SIGTERM lets the helper close an open talk before it leaves. One that does not leave is killed, or the
  // bridge would wait for its exit forever.
  function terminate(proc: Proc) {
    proc.kill();
    const timer = setTimeout(() => proc.kill("SIGKILL"), options.helperKillMs ?? KILL_MS);
    void proc.exited.then(() => clearTimeout(timer));
  }

  function onRecord(proc: Proc, record: HelperRecord) {
    if (record.type === "video") return relayVideo(record);
    if (record.type === "log") return log(`helper: ${record.text.trimEnd()}`);
    const current = live();
    if (current?.proc !== proc) return;
    current.status = record.status;
    broadcast({ t: "status", ...record.status });
  }

  function spawnHelper() {
    const startedAt = performance.now();
    let proc: Proc;
    try {
      proc = Bun.spawn(helperCmd, {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
        env: { ...process.env, ...options.helperEnv },
      });
    } catch (error) {
      log(`cannot start helper ${options.helper}: ${error}`);
      restartLater(startedAt);
      return;
    }
    helper = { at: "running", proc, startedAt, status: null };
    log(`helper started, pid ${proc.pid}`);
    tellHelper({ bitrate });
    quiet();
    void (async () => {
      const feed = createRecordParser((record) => onRecord(proc, record));
      try {
        for await (const chunk of proc.stdout) feed(chunk);
      } catch (error) {
        log(`helper stream is broken: ${error}`);
        terminate(proc);
      }
      helperExited(proc, await proc.exited);
    })();
  }

  function restartLater(startedAt: number) {
    broadcast({ t: "notice", level: "error", text: "Mac helper stopped. Restarting" });
    backoffMs = performance.now() - startedAt > STABLE_RUN_MS ? BACKOFF_MIN_MS : Math.min(backoffMs * 2, BACKOFF_MAX_MS);
    log(`restarting helper in ${backoffMs} ms`);
    helper = { at: "backoff", timer: setTimeout(spawnHelper, backoffMs) };
  }

  function helperExited(proc: Proc, code: number) {
    const was = helper;
    if (!("proc" in was) || was.proc !== proc) return;
    log(`helper exited with code ${code}`);
    for (const ws of clients) ws.data.needsKey = true;
    if (was.at === "stopping") {
      helper = { at: "stopped" };
      if (watched()) spawnHelper();
    } else if (was.at === "grace") {
      clearTimeout(was.timer);
      helper = { at: "stopped" };
    } else if (code === HELPER_EXIT_BUSY) {
      helper = { at: "blocked" };
      broadcast({ t: "notice", level: "error", text: HELPER_BUSY });
    } else {
      restartLater(was.startedAt);
    }
  }

  function helperWanted() {
    if (!quietTimer) quiet();
    if (helper.at === "stopped" || helper.at === "blocked") {
      spawnHelper();
    } else if (helper.at === "grace") {
      clearTimeout(helper.timer);
      helper = { at: "running", proc: helper.proc, startedAt: helper.startedAt, status: helper.status };
    }
  }

  function helperMaybeUnwanted() {
    if (watched()) return;
    quiet();
    if (helper.at === "running") {
      const { proc } = helper;
      const timer = setTimeout(() => {
        log(`nobody has watched for ${graceMs} ms, stopping the helper`);
        terminate(proc);
        helper = { at: "stopping", proc };
      }, graceMs);
      helper = { ...helper, at: "grace", timer };
    } else if (helper.at === "backoff") {
      clearTimeout(helper.timer);
      helper = { at: "stopped" };
    } else if (helper.at === "blocked") {
      helper = { at: "stopped" };
    }
  }

  function runCommand(ws: Socket, name: Command) {
    log(`client ${ws.data.id} sent ${name}`);
    const status = live()?.status;
    if (!status) return send(ws, { t: "notice", level: "error", text: "Mac helper is not ready" });
    if (name === "stop") {
      if (!status.accessibility) return send(ws, { t: "notice", level: "error", text: STOP_NEEDS_ACCESSIBILITY });
      tellHelper({ skydive: "stop" });
      return send(ws, { t: "notice", level: "info", text: "Stop sent to Skydive" });
    }
    // The helper owns the view and answers every step with a status, also when nothing changed.
    tellHelper({ step: name });
  }

  // The one talk in progress. There is one virtual microphone, so a new talk ends the previous one.
  type Talk = { owner: Socket; proc: Subprocess<"pipe", "ignore", "inherit"> };
  let talk: Talk | null = null;

  // The page records until it is told the talk is off.
  function talkFailed(ws: Socket, text: string) {
    send(ws, { t: "talk", on: false });
    send(ws, { t: "notice", level: "error", text });
  }

  function startTalk(ws: Socket) {
    if (!options.player) return talkFailed(ws, NO_VIRTUAL_MIC);
    endTalk();
    let proc: Talk["proc"];
    try {
      proc = Bun.spawn(options.player, { stdin: "pipe", stdout: "ignore", stderr: "inherit" });
    } catch (error) {
      log(`cannot start the voice player: ${error}`);
      return talkFailed(ws, VOICE_FAILED);
    }
    const mine: Talk = { owner: ws, proc };
    talk = mine;
    log(`client ${ws.data.id} started a talk`);
    tellHelper({ skydive: "voice.start" });
    send(ws, { t: "talk", on: true });
    // The player ends by itself after the talk. Ending earlier means it could not play.
    proc.exited.then((code) => {
      if (talk !== mine) return;
      talk = null;
      log(`voice player exited with code ${code} during a talk`);
      tellHelper({ skydive: "voice.end" });
      talkFailed(ws, VOICE_FAILED);
    });
  }

  function endTalk() {
    if (!talk) return;
    const { owner, proc } = talk;
    talk = null;
    log(`client ${owner.data.id} ended a talk`);
    send(owner, { t: "talk", on: false });
    // Closing the input at once cuts the last words, and so would ending Skydive's voice session before they played.
    setTimeout(async () => {
      proc.stdin.end();
      await proc.exited;
      if (!talk) tellHelper({ skydive: "voice.end" });
    }, options.playerDrainMs ?? 500);
  }

  function talkAudio(ws: Socket, chunk: Uint8Array) {
    if (talk?.owner !== ws) return;
    talk.proc.stdin.write(chunk);
    talk.proc.stdin.flush();
  }

  function keyMatches(given: string | null) {
    const want = Buffer.from(options.accessKey);
    const got = Buffer.from(given ?? "");
    return want.length === got.length && timingSafeEqual(want, got);
  }

  // Nothing served here is secret, so the browser may keep it, and asks on each load whether it changed.
  // The page's address carries the access key, so nothing the page asks for may name it in a Referer header.
  async function serveStatic(req: Request, pathname: string) {
    const shared = SHARED[pathname];
    const name = STATIC[pathname];
    if (!shared && !name) return new Response("not found", { status: 404 });
    const file = Bun.file(shared ? join(APP_DIR, "shared", shared) : join(GLASSES_DIR, name!));
    // The page imports its neighbours as .js.
    const body = shared ? new Bun.Transpiler({ loader: "ts" }).transformSync(await file.text()).replaceAll('.ts"', '.js"') : await file.bytes();
    const etag = `"${Bun.hash(body).toString(36)}"`;
    const headers = {
      "cache-control": "no-cache",
      etag,
      "content-type": shared ? "text/javascript; charset=utf-8" : file.type,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    };
    if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(body, { headers });
  }

  let nextClientId = 1;
  const server: Server<Client> = Bun.serve<Client, never>({
    port: options.port,
    hostname: options.hostname ?? "127.0.0.1",
    maxRequestBodySize: LOG_MAX_BYTES,
    fetch(req, srv) {
      const { pathname, searchParams } = new URL(req.url);
      const authorized = keyMatches(searchParams.get("k"));
      if (pathname === "/log" && req.method === "POST") {
        if (!authorized) return new Response("wrong key", { status: 403 });
        return req.text().then((text) => {
          for (const line of text.split("\n")) log(`page: ${line}`);
          return new Response("ok");
        });
      }
      if (pathname === "/probe-bytes") {
        if (!authorized) return new Response("wrong key", { status: 403 });
        // Random, so that nothing on the way can compress it.
        const body = new Uint8Array(Math.min(Math.max(Number(searchParams.get("n")) || 0, 0), PROBE_MAX_BYTES));
        for (let at = 0; at < body.length; at += 65_536) crypto.getRandomValues(body.subarray(at, at + 65_536));
        return new Response(body, { headers: { "cache-control": "no-store", "content-type": "application/octet-stream" } });
      }
      if (pathname !== "/ws") return serveStatic(req, pathname);
      if (!authorized) return new Response("wrong key", { status: 403 });
      const data: Client = { id: nextClientId++, h264: false, saidHello: false, needsKey: true, held: false };
      return srv.upgrade(req, { data }) ? undefined : new Response("expected a WebSocket", { status: 400 });
    },
    websocket: {
      maxPayloadLength: TALK.maxChunkBytes,
      open(ws) {
        clients.add(ws);
        log(`client ${ws.data.id} connected`);
      },
      message(ws, raw) {
        if (typeof raw !== "string") return talkAudio(ws, raw);
        const msg = parseClientMsg(raw);
        if (!msg) return log(`client ${ws.data.id} sent an invalid message`);
        switch (msg.t) {
          case "ping":
            send(ws, { t: "pong", id: msg.id, serverNow: wallClock() });
            break;
          case "cmd":
            runCommand(ws, msg.name);
            break;
          case "pan":
            tellHelper({ pan: { dx: msg.dx, dy: msg.dy } });
            break;
          case "zoom":
            tellHelper({ zoom: msg.by });
            break;
          case "rtc":
            if (options.direct === false) break;
            if (msg.sdp === null) return direct.drop(ws.data.id);
            void direct.answer(ws.data.id, msg.sdp).then((sdp) => sdp && clients.has(ws) && send(ws, { t: "rtc", sdp }));
            break;
          case "talk":
            if (msg.on) startTalk(ws);
            else if (talk?.owner === ws) endTalk();
            break;
          case "behind":
            if (ws.data.held) break;
            log(`client ${ws.data.id} is behind, holding its video`);
            ws.data.held = true;
            // What waits on the direct path is late already, and held travels on the WebSocket.
            direct.drop(ws.data.id);
            send(ws, { t: "held" });
            setBitrate(Math.max(Math.min(BITRATE.floor, targetBitrate), Math.round(bitrate * BITRATE.down)));
            quiet();
            break;
          case "caught":
            if (!ws.data.held) break;
            ws.data.held = false;
            ws.data.needsKey = true;
            wantKeyFrame();
            break;
          case "hello": {
            ws.data.saidHello = true;
            ws.data.h264 = msg.h264;
            ws.data.needsKey = true;
            ws.data.held = false;
            helperWanted();
            // With no helper up yet, the status and a key frame come by themselves once it is.
            const status = live()?.status;
            if (status) send(ws, { t: "status", ...status });
            if (msg.h264) wantKeyFrame();
          }
        }
      },
      close(ws) {
        clients.delete(ws);
        direct.drop(ws.data.id);
        if (talk?.owner === ws) endTalk();
        log(`client ${ws.data.id} disconnected`);
        helperMaybeUnwanted();
      },
    },
  });

  return {
    port: server.port ?? options.port,
    async stop() {
      endTalk();
      direct.stop();
      const was = helper;
      helper = { at: "closed" };
      clearTimeout(quietTimer);
      if ("timer" in was) clearTimeout(was.timer);
      if ("proc" in was) {
        terminate(was.proc);
        await was.proc.exited;
      }
      await server.stop(true);
    },
  };
}
