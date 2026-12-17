// Constants come from shared/protocol.ts. The bridge serves it as /protocol.js, with the types stripped.
import { BEHIND, DOUBLE_PINCH_MS, KEYMAP, PINCH_KEY, TALK, TAP_MS } from "./protocol.js";
import { reportBattery } from "./battery.js";
import { createDirect } from "./direct.js";
import { createScreen, h264Supported } from "./screen.js";

const STRIP_VISIBLE_MS = 2000;
const NOTICE_VISIBLE_MS = 3000;
const ACK_VISIBLE_MS = 600;
const PING_EVERY_MS = 2000;
const SILENCE_LIMIT_MS = 6000;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 8000;
const CLOCK_SAMPLES = 8;
const GRANT_SCREEN_RECORDING = "Grant Screen Recording to the Mac helper";

const ACK_LABEL = {
  "display.prev": "‹ Display",
  "display.next": "Display ›",
  "zoom.in": "Zoom +",
  "zoom.out": "Zoom −",
  stop: "Stop",
};

const $ = (id) => document.getElementById(id);
const line = $("line");
const ack = $("ack");
const strip = $("strip");
const now = () => performance.timeOrigin + performance.now();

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
  renderStats();
}

let ackTimer = 0;
// A step the Mac will ignore gets its own label, so it does not look like a missed gesture.
function ackLabel(command) {
  if (!lastStatus) return ACK_LABEL[command];
  const end = screen.zoomEnd(command);
  if (end) return end === "closest" ? "Closest zoom" : "Widest zoom";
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
let late = 0; // frames in a row older than BEHIND.ageMs
let catching = false; // behind was said, and held has not come yet
let settledAt = 0; // no frame counts as late before this. Infinity: the key frame after caught is not painted yet
function recordPaint(captureMs) {
  const t = now();
  const offset = clockOffset();
  const latency = offset === undefined ? null : t + offset - captureMs;
  paints.push({ t, latency });
  restartMs = 0;
  if (settledAt === Infinity) settledAt = t + BEHIND.settleMs;
  late = latency > BEHIND.ageMs && t >= settledAt ? late + 1 : 0;
  if (late >= BEHIND.frames && !catching && ws?.readyState === WebSocket.OPEN) {
    catching = true;
    sendJson({ t: "behind" });
  }
  return latency;
}
// The bridge's answer to behind. All that was queued has arrived, and the next frame is a fresh key frame.
function onHeld() {
  if (!catching) return;
  catching = false;
  late = 0;
  settledAt = Infinity;
  screen.reset();
  sendJson({ t: "caught" });
}
function renderStats() {
  const cutoff = now() - 1000;
  paints = paints.filter((p) => p.t >= cutoff);
  if (strip.classList.contains("faded")) return;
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
  if (!status.screenCapture) pin(GRANT_SCREEN_RECORDING, "error");
  else if (pinned?.text === GRANT_SCREEN_RECORDING) pin(null);
  lastStatus = status;
  screen.onStatus(status);
}

let ws = null;
let canDecode = null; // not known until the decoder has been asked

// A fresh hello makes the bridge send a key frame first. A decoder that fails again before it has painted
// a frame waits longer each time.
let restartMs = 0;
let restartTimer = 0;
function restartVideo() {
  if (restartTimer) return;
  const restart = () => {
    restartTimer = 0;
    screen.reset();
    sendJson({ t: "hello", h264: true });
  };
  if (restartMs) restartTimer = setTimeout(restart, restartMs);
  else restart();
  restartMs = Math.min(Math.max(restartMs * 2, RETRY_MIN_MS), RETRY_MAX_MS);
}
const report = (line) => fetch(`/log${location.search}`, { method: "POST", body: line, keepalive: true }).catch(() => {});
const screen = createScreen($("screen"), { painted: recordPaint, broken: restartVideo, send: sendJson, report });
const direct = createDirect({ send: sendJson, frame: (data) => screen.frame(data, true), report });

// Sent when the socket is open and the decoder has been asked, whichever comes last.
function hello() {
  if (canDecode === null || ws?.readyState !== WebSocket.OPEN) return;
  if (canDecode) {
    screen.reset();
    direct.start();
    pin(null);
  }
  sendJson({ t: "hello", h264: canDecode });
}

let retryMs = RETRY_MIN_MS;
let retryTimer = 0;
let lastMessageAt = 0;
function connect() {
  clearTimeout(retryTimer);
  // The access key rides along from the page address.
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws${location.search}`);
  socket.binaryType = "arraybuffer";
  ws = socket;
  socket.onopen = () => {
    retryMs = RETRY_MIN_MS;
    lastMessageAt = now();
    clockSamples = [];
    pingSentAt.clear();
    late = 0;
    catching = false;
    settledAt = 0;
    hello();
    sendPing();
    showStrip();
  };
  socket.onmessage = (event) => {
    lastMessageAt = now();
    if (typeof event.data !== "string") return screen.frame(event.data);
    const msg = JSON.parse(event.data);
    if (msg.t === "status") renderStatus(msg);
    else if (msg.t === "notice") showNotice(msg.text, msg.level);
    else if (msg.t === "talk") onTalk(msg.on);
    else if (msg.t === "pong") onPong(msg);
    else if (msg.t === "rtc") direct.answer(msg.sdp);
    else if (msg.t === "held") onHeld();
  };
  socket.onclose = () => drop(socket);
}

// The socket is over, whether it closed or went quiet. A dead link can keep onclose waiting for a minute,
// so the page does not wait for it.
let asleep = false;
function drop(socket) {
  if (ws !== socket) return;
  ws = null;
  socket.onopen = socket.onmessage = socket.onclose = null;
  socket.close();
  direct.close();
  stopRecording();
  talksEnded = 0;
  $("talk").hidden = true;
  if (asleep) return;
  if (canDecode) pin("Reconnecting");
  retryTimer = setTimeout(connect, retryMs);
  retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
}

function wake() {
  retryMs = RETRY_MIN_MS;
  if (!ws && !asleep) connect();
}
// Out of sight the page lets go of the socket, so the Mac stops capturing, and of the microphone.
document.addEventListener("visibilitychange", () => {
  asleep = document.hidden;
  if (!asleep) return wake();
  clearTimeout(retryTimer);
  if (ws) drop(ws);
});
addEventListener("online", wake);

function sendPing() {
  if (ws?.readyState !== WebSocket.OPEN) return;
  if (now() - lastMessageAt > SILENCE_LIMIT_MS) return drop(ws);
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
// The bridge says off once for every talk, whoever ended it. These are the talks this page ended itself and
// has not heard that off for yet. Any other off means the Mac ended the talk that is being recorded.
let talksEnded = 0;
function onTalk(on) {
  $("talk").hidden = !on;
  if (on) return;
  if (talksEnded) talksEnded--;
  else stopRecording(true);
}

async function startRecording() {
  if (recording) return;
  if (ws?.readyState !== WebSocket.OPEN) return showNotice("Not connected to the Mac", "error");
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
  const socket = ws;
  try {
    const recorder = new MediaRecorder(stream, { mimeType: TALK.mimeType, audioBitsPerSecond: TALK.bitsPerSecond });
    // Chunks are read one after another, so they leave in the order they were recorded.
    let sent = Promise.resolve();
    recorder.ondataavailable = (event) => {
      sent = sent.then(async () => {
        const chunk = await event.data.arrayBuffer();
        if (chunk.byteLength && socket.readyState === WebSocket.OPEN) socket.send(chunk);
      });
    };
    recorder.onstop = () => {
      stream.getTracks().forEach((track) => track.stop());
      // It stopped by itself.
      if (recording === mine) stopRecording();
      sent.then(() => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ t: "talk", on: false })));
    };
    recorder.start(TALK.chunkMs);
    mine.recorder = recorder;
  } catch {
    stream.getTracks().forEach((track) => track.stop());
    recording = null;
    return showNotice("This browser cannot record a talk", "error");
  }
  socket.send(JSON.stringify({ t: "talk", on: true }));
}

function stopRecording(byTheMac = false) {
  const was = recording;
  recording = null;
  if (!was?.recorder) return;
  if (!byTheMac) talksEnded++;
  if (was.recorder.state !== "inactive") was.recorder.stop();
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
  const pan = { dx: press.dx / innerWidth, dy: press.dy / innerHeight };
  sendJson({ t: "pan", ...pan });
  screen.pan(pan.dx, pan.dy);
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
  screen.step(command);
});

connect();
reportBattery(report);
canDecode = await h264Supported();
if (!canDecode) pin("This browser cannot decode the stream", "error");
hello();
