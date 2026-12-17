// Constants come from app/shared/protocol.ts. The bridge serves it as /protocol.js, with the types stripped.
import { DOUBLE_PINCH_MS, FRAME_HEADER_BYTES, FRAME_KEY, KEYMAP, PINCH_KEY, TALK, TAP_MS, VIDEO, ZOOMS } from "./protocol.js";

const STRIP_VISIBLE_MS = 2000;
const NOTICE_VISIBLE_MS = 3000;
const ACK_VISIBLE_MS = 600;
const PING_EVERY_MS = 2000;
const SILENCE_LIMIT_MS = 6000;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 8000;
const CLOCK_SAMPLES = 8;
const DECODE_QUEUE_LIMIT = VIDEO.fps;

const ACK_LABEL = {
  "display.prev": "‹ Display",
  "display.next": "Display ›",
  "zoom.in": "Zoom +",
  "zoom.out": "Zoom −",
  stop: "Stop",
};

const $ = (id) => document.getElementById(id);
const canvas = $("screen");
const ctx = canvas.getContext("2d");
const line = $("line");
const ack = $("ack");
const strip = $("strip");
const now = () => performance.timeOrigin + performance.now();

canvas.width = VIDEO.width;
canvas.height = VIDEO.height;

// The top line shows one thing: a pinned message (connection state) wins over a timed notice.
let pinned = null;
let notice = null;
let noticeTimer = 0;
function renderLine() {
  const shown = pinned ?? notice;
  line.hidden = !shown;
  if (!shown) return;
  line.textContent = shown.text;
  line.classList.toggle("error", shown.level === "error");
}
function pin(text, level = "info") {
  pinned = text ? { text, level } : null;
  renderLine();
}
function showNotice(text, level) {
  notice = { text, level };
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    notice = null;
    renderLine();
  }, NOTICE_VISIBLE_MS);
  renderLine();
}

let stripTimer = 0;
function showStrip() {
  strip.hidden = false;
  strip.classList.remove("faded");
  clearTimeout(stripTimer);
  stripTimer = setTimeout(() => strip.classList.add("faded"), STRIP_VISIBLE_MS);
}

let ackTimer = 0;
// A step the Mac will ignore gets its own label, so it does not look like a missed gesture.
function ackLabel(command) {
  if (!lastStatus) return ACK_LABEL[command];
  const { zoom } = lastStatus.view;
  if (command === "zoom.in" && zoom === ZOOMS[ZOOMS.length - 1]) return "Closest zoom";
  if (command === "zoom.out" && zoom === ZOOMS[0]) return "Widest zoom";
  if (command.startsWith("display.") && lastStatus.displayCount < 2) return "One display";
  return ACK_LABEL[command];
}

function showAck(command) {
  ack.textContent = ackLabel(command);
  ack.hidden = false;
  clearTimeout(ackTimer);
  ackTimer = setTimeout(() => (ack.hidden = true), ACK_VISIBLE_MS);
}

// Clock offset to the bridge: the sample with the shortest round trip among the recent ones is the most exact.
let clockSamples = [];
let pingId = 0;
const pingSentAt = new Map();
function clockOffset() {
  return clockSamples.reduce((best, s) => (s.rtt < best.rtt ? s : best), clockSamples[0])?.offset;
}
function onPong(msg) {
  const sentAt = pingSentAt.get(msg.id);
  if (sentAt === undefined) return;
  pingSentAt.delete(msg.id);
  const receivedAt = now();
  clockSamples.push({ rtt: receivedAt - sentAt, offset: msg.serverNow - (sentAt + receivedAt) / 2 });
  if (clockSamples.length > CLOCK_SAMPLES) clockSamples.shift();
}

// Paint times and latencies of the last second.
let paints = [];
function recordPaint(captureMs) {
  const t = now();
  const offset = clockOffset();
  paints.push({ t, latency: offset === undefined ? null : t + offset - captureMs });
}
function renderStats() {
  const cutoff = now() - 1000;
  paints = paints.filter((p) => p.t >= cutoff);
  const latencies = paints.map((p) => p.latency).filter((l) => l !== null).sort((a, b) => a - b);
  // The Mac sends frames only when the screen changes, so no paints means a still screen.
  $("strip-fps").textContent = paints.length ? `${paints.length} fps` : "still";
  $("strip-latency").textContent = latencies.length ? `${Math.round(latencies[latencies.length >> 1])} ms` : "– ms";
}
setInterval(renderStats, 500);

let lastStatus = null;
function renderStatus(status) {
  $("strip-display").textContent = `Display ${status.view.display + 1} of ${status.displayCount}`;
  $("strip-zoom").textContent = status.view.zoom;
  $("strip-skydive").textContent = status.skydive === "off" ? "" : `Skydive ${status.skydive}`;
  // Skydive changing what it does is worth a glance, so the strip comes back.
  if (lastStatus && lastStatus.skydive !== status.skydive) showStrip();
  if (!status.screenCapture) pin("Grant Screen Recording to the Mac helper", "error");
  else if (pinned?.text.startsWith("Grant Screen Recording")) pin(null);
  lastStatus = status;
}

// Frames given to the decoder and frames it gave back. A decoder that holds frames shows as a lasting gap.
let decoded = 0;
let painted = 0;
let reportedGap = null;
setInterval(() => {
  const gap = decoded - painted;
  if (gap === reportedGap || !decoded) return;
  reportedGap = gap;
  fetch(`/gesture-log${location.search}`, { method: "POST", body: `decoder gap ${gap} (decoded ${decoded}, painted ${painted})`, keepalive: true }).catch(() => {});
}, 1000);

let ws = null;
let decoder = null;
let waitingForKey = true;
let canDecode = false;
const captureMsBySeq = new Map();

function resetDecoder() {
  if (decoder && decoder.state !== "closed") decoder.close();
  waitingForKey = true;
  captureMsBySeq.clear();
  const mine = new VideoDecoder({
    output(frame) {
      if (decoder === mine) {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        ctx.drawImage(frame, 0, 0);
        painted++;
        recordPaint(captureMsBySeq.get(frame.timestamp));
        captureMsBySeq.delete(frame.timestamp);
      }
      frame.close();
    },
    error() {
      if (decoder === mine) restartVideo();
    },
  });
  mine.configure({ codec: VIDEO.codec, optimizeForLatency: true });
  decoder = mine;
}

// A fresh hello makes the bridge send a key frame first.
function restartVideo() {
  resetDecoder();
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "hello", h264: true }));
}

function onFrame(data) {
  if (!canDecode) return;
  const view = new DataView(data);
  const kind = view.getUint8(0);
  if (waitingForKey && kind !== FRAME_KEY) return;
  if (decoder.decodeQueueSize > DECODE_QUEUE_LIMIT) return restartVideo();
  waitingForKey = false;
  const seq = view.getUint32(9, true);
  decoded++;
  captureMsBySeq.set(seq, view.getFloat64(1, true));
  decoder.decode(
    new EncodedVideoChunk({
      type: kind === FRAME_KEY ? "key" : "delta",
      timestamp: seq,
      data: new Uint8Array(data, FRAME_HEADER_BYTES),
    }),
  );
}

let retryMs = RETRY_MIN_MS;
let lastMessageAt = 0;
function connect() {
  // The access key rides along from the page address.
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws${location.search}`);
  socket.binaryType = "arraybuffer";
  ws = socket;
  socket.onopen = () => {
    retryMs = RETRY_MIN_MS;
    lastMessageAt = now();
    clockSamples = [];
    pingSentAt.clear();
    if (canDecode) resetDecoder();
    socket.send(JSON.stringify({ t: "hello", h264: canDecode }));
    sendPing();
    if (canDecode) pin(null);
    showStrip();
  };
  socket.onmessage = (event) => {
    lastMessageAt = now();
    if (typeof event.data !== "string") return onFrame(event.data);
    const msg = JSON.parse(event.data);
    if (msg.t === "status") renderStatus(msg);
    else if (msg.t === "notice") showNotice(msg.text, msg.level);
    else if (msg.t === "talk") onTalk(msg.on);
    else if (msg.t === "pong") onPong(msg);
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    stopRecording();
    onTalk(false);
    if (canDecode) pin("Reconnecting");
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  };
}

function sendPing() {
  if (ws?.readyState !== WebSocket.OPEN) return;
  // A link that went quiet without closing: drop it and reconnect.
  if (now() - lastMessageAt > SILENCE_LIMIT_MS) return ws.close();
  const id = pingId++;
  pingSentAt.set(id, now());
  ws.send(JSON.stringify({ t: "ping", id }));
}
setInterval(sendPing, PING_EVERY_MS);

function sendJson(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// A talk: the microphone is recorded as one WebM/Opus stream and sent in chunks while it lasts.
// `recording` is what this page does. The indicator shows what the Mac confirmed.
let recording = null; // { recorder }, with recorder null while the microphone opens
function onTalk(on) {
  $("talk").hidden = !on;
}

async function startRecording() {
  if (recording) return;
  const mine = (recording = { recorder: null });
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch {
    if (recording === mine) recording = null;
    return showNotice("Allow the microphone to talk", "error");
  }
  // The talk was cancelled while the microphone was opening.
  if (recording !== mine) return stream.getTracks().forEach((track) => track.stop());
  const recorder = new MediaRecorder(stream, { mimeType: TALK.mimeType, audioBitsPerSecond: TALK.bitsPerSecond });
  const socket = ws;
  // Chunks are read one after another, so they leave in the order they were recorded.
  let sent = Promise.resolve();
  recorder.ondataavailable = (event) => {
    sent = sent.then(async () => {
      const chunk = await event.data.arrayBuffer();
      if (chunk.byteLength && socket?.readyState === WebSocket.OPEN) socket.send(chunk);
    });
  };
  recorder.onstop = () => {
    stream.getTracks().forEach((track) => track.stop());
    sent.then(() => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ t: "talk", on: false })));
  };
  mine.recorder = recorder;
  sendJson({ t: "talk", on: true });
  recorder.start(TALK.chunkMs);
}

function stopRecording() {
  const was = recording;
  recording = null;
  if (was?.recorder && was.recorder.state !== "inactive") was.recorder.stop();
}

let lastPinchAt = -Infinity;
function onPinch() {
  const t = now();
  const double = t - lastPinchAt < DOUBLE_PINCH_MS;
  lastPinchAt = double ? -Infinity : t;
  if (double) {
    // The first pinch of the pair started a talk. Drop it and stop Skydive.
    stopRecording();
    showAck("stop");
    return sendJson({ t: "cmd", name: "stop" });
  }
  if (recording) stopRecording();
  else startRecording();
}

// The band sends a pinch twice: as Enter and as a pointer press. The pointer tells a pinch from a drag, so once
// one has been seen Enter is ignored. Until then Enter waits a moment for it, which covers input without a pointer.
let pointerSeen = false;
const POINTER_WAIT_MS = 100;

// One press. The press itself is always reported at the display center, so the drag is measured between moves.
let press = null; // { at, moved, x, y, dx, dy }
let panFrame = 0;
function sendPan() {
  panFrame = 0;
  if (!press || (!press.dx && !press.dy)) return;
  sendJson({ t: "pan", dx: press.dx / innerWidth, dy: press.dy / innerHeight });
  press.dx = press.dy = 0;
}
addEventListener("pointerdown", () => {
  pointerSeen = true;
  press = { at: now(), moved: false, x: null, y: null, dx: 0, dy: 0 };
});
addEventListener("pointermove", (event) => {
  if (!press) return;
  if (press.x !== null) {
    press.moved = true;
    press.dx += event.clientX - press.x;
    press.dy += event.clientY - press.y;
    // At most one pan per painted frame.
    panFrame ||= requestAnimationFrame(sendPan);
  }
  press.x = event.clientX;
  press.y = event.clientY;
});
function endPress(event) {
  const was = press;
  if (!was) return;
  sendPan();
  press = null;
  if (event.type === "pointerup" && !was.moved && now() - was.at < TAP_MS) {
    showStrip();
    onPinch();
  }
}
addEventListener("pointerup", endPress);
addEventListener("pointercancel", endPress);

addEventListener("keydown", (event) => {
  const command = KEYMAP[event.key];
  if (!command && event.key !== PINCH_KEY) return;
  event.preventDefault();
  if (event.repeat) return;
  showStrip();
  if (!command) return void setTimeout(() => pointerSeen || onPinch(), POINTER_WAIT_MS);
  showAck(command);
  sendJson({ t: "cmd", name: command });
});

async function h264Supported() {
  if (typeof VideoDecoder === "undefined") return false;
  try {
    return (await VideoDecoder.isConfigSupported({ codec: VIDEO.codec, optimizeForLatency: true })).supported === true;
  } catch {
    return false;
  }
}

canDecode = await h264Supported();
if (!canDecode) pin("This browser cannot decode the stream", "error");
connect();
