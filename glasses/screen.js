// The Mac's screen: decodes the frames, paints them, and moves the picture itself while the Mac catches up.
// Each frame says which crop of the display it shows. A pan or a zoom changes the crop the wearer wants at once:
// the last frame is drawn where it belongs in that crop, and every frame that arrives is drawn the same way
// until the Mac's crop is the wanted one.
import { FRAME_HEADER_BYTES, FRAME_KEY, VIDEO, VIEW } from "./protocol.js";
import { fit, frameView, panned, placed, sameCrop, zoomed } from "./view.js";

// More frames than this waiting in the decoder is a picture that runs late. It starts again from a key frame.
const DECODE_QUEUE_LIMIT = 5;
const REPORT_EVERY_MS = 5000;
// After the last pan or zoom the Mac has this long to show the wanted crop. Then its own crop is believed.
const SETTLE_MS = 400;
// Wheel travel that doubles the picture. A browser reports a trackpad pinch as a wheel with the control key.
const WHEEL_DOUBLE = 300;
const PINCH_DOUBLE = 60;

export async function h264Supported() {
  if (typeof VideoDecoder === "undefined") return false;
  try {
    return (await VideoDecoder.isConfigSupported({ codec: VIDEO.codec, optimizeForLatency: true })).supported === true;
  } catch {
    return false;
  }
}

// painted(captureMs): a frame is on the canvas. Returns its age in ms, or null while the clocks are not matched.
// broken(): the decoder needs a fresh key frame. send(msg): to the bridge. report(line): to the bridge's log.
export function createScreen(canvas, { painted, broken, send, report }) {
  const ctx = canvas.getContext("2d", { alpha: false });
  canvas.width = VIDEO.width;
  canvas.height = VIDEO.height;

  let decoder = null;
  let waitingForKey = true;
  let newest = -1; // sequence number of the last frame given to the decoder
  const sent = new Map(); // by sequence number: what is known of a frame the decoder holds

  let display = null; // size of the Mac's display in points
  let displayId = null;
  let shown = null; // { frame, crop, cursor }: the newest decoded frame, kept open to be drawn again
  let wanted = null; // the crop the wearer asked for, while the Mac's frames show another
  let settle = 0;
  let askedAt = null; // when the wearer first asked for another crop than the one shown
  let ages = [];
  let direct = 0; // frames of `ages` that came on the direct path
  const middle = (sorted, q) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);

  // What the screen was like on this device, for whoever reads the bridge's log.
  setInterval(() => {
    if (!ages.length && !sent.size) return;
    const known = ages.filter((age) => age !== null).sort((a, b) => a - b);
    report(`screen ${ages.length} frames in ${REPORT_EVERY_MS / 1000} s, ${direct} of them direct, age p50 ${known.length ? middle(known, 0.5) : "?"} p95 ${known.length ? middle(known, 0.95) : "?"} ms, ${sent.size} in the decoder`);
    ages = [];
    direct = 0;
  }, REPORT_EVERY_MS);

  function paint() {
    if (!shown) return;
    if (!wanted || sameCrop(wanted, shown.crop)) return ctx.drawImage(shown.frame, 0, 0);
    const from = fit(shown.crop);
    const to = placed(shown.crop, wanted);
    const clip = fit(wanted);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(clip.x, clip.y, clip.width, clip.height);
    ctx.clip();
    ctx.drawImage(shown.frame, from.x, from.y, from.width, from.height, to.x, to.y, to.width, to.height);
    ctx.restore();
  }

  function want(crop) {
    if (!wanted) askedAt = { at: performance.now(), crop: shown.crop };
    wanted = crop;
    clearTimeout(settle);
    settle = setTimeout(() => {
      wanted = null;
      askedAt = null;
      paint();
    }, SETTLE_MS);
    paint();
  }

  function forget() {
    shown?.frame.close();
    shown = null;
    wanted = null;
    askedAt = null;
    clearTimeout(settle);
  }

  function reset() {
    if (decoder && decoder.state !== "closed") decoder.close();
    waitingForKey = true;
    newest = -1;
    sent.clear();
    forget();
    const mine = new VideoDecoder({
      output(frame) {
        const known = sent.get(frame.timestamp);
        sent.delete(frame.timestamp);
        if (decoder !== mine || !known) return frame.close();
        shown?.frame.close();
        shown = { frame, crop: known.crop, cursor: known.cursor };
        paint();
        ages.push(painted(known.captureMs));
        if (known.onDirect) direct++;
        if (askedAt && !sameCrop(known.crop, askedAt.crop)) {
          report(`view change shown by the Mac after ${Math.round(performance.now() - askedAt.at)} ms`);
          askedAt = null;
        }
      },
      error() {
        if (decoder === mine) broken();
      },
    });
    mine.configure({ codec: VIDEO.codec, optimizeForLatency: true });
    decoder = mine;
  }

  function frame(data, onDirect = false) {
    // A decoder that failed takes nothing until it is made again.
    if (decoder?.state !== "configured") return;
    const view = new DataView(data);
    const kind = view.getUint8(0);
    const seq = view.getUint32(9, true);
    // Video changes between the WebSocket and the direct path at a key frame. What was still in flight on the
    // path it left arrives late and is older than that key frame.
    if (seq <= newest) return;
    if (waitingForKey && kind !== FRAME_KEY) return;
    if (decoder.decodeQueueSize > DECODE_QUEUE_LIMIT) return broken();
    waitingForKey = false;
    newest = seq;
    sent.set(seq, { captureMs: view.getFloat64(1, true), onDirect, ...frameView(view) });
    decoder.decode(
      new EncodedVideoChunk({
        type: kind === FRAME_KEY ? "key" : "delta",
        timestamp: seq,
        data: new Uint8Array(data, FRAME_HEADER_BYTES),
      }),
    );
  }

  const current = () => (display && shown ? (wanted ?? shown.crop) : null);

  function pan(dx, dy) {
    const crop = current();
    if (crop) want(panned(crop, display, dx, dy));
  }

  function zoom(by) {
    const crop = current();
    if (crop) want(zoomed(crop, display, shown.cursor, by));
  }

  // "closest" or "widest" when a zoom step that way changes nothing, else null.
  function zoomEnd(command) {
    const crop = current();
    if (!crop) return null;
    if (command === "zoom.in" && Math.max(crop.width, crop.height) <= VIEW.minSide) return "closest";
    if (command === "zoom.out" && crop.width >= display.width && crop.height >= display.height) return "widest";
    return null;
  }

  // Desktop browsers only. The wheel zooms without steps: its travel is gathered and sent once per painted frame.
  let wheelBy = 1;
  let wheelFrame = 0;
  addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      wheelBy *= 2 ** (-event.deltaY / (event.ctrlKey ? PINCH_DOUBLE : WHEEL_DOUBLE));
      wheelFrame ||= requestAnimationFrame(() => {
        wheelFrame = 0;
        const by = Math.min(Math.max(wheelBy, 1 / VIEW.maxZoomBy), VIEW.maxZoomBy);
        wheelBy = 1;
        if (by === 1) return;
        send({ t: "zoom", by });
        zoom(by);
      });
    },
    { passive: false },
  );

  return {
    reset,
    frame,
    pan,
    zoomEnd,
    // A view step the bridge was just sent.
    step(command) {
      if (command === "zoom.in") zoom(VIEW.step);
      else if (command === "zoom.out") zoom(1 / VIEW.step);
    },
    // Another display has other crops, also one of the same size, so what was wanted on the old one is over.
    onStatus({ view, displaySize }) {
      const id = `${view.display} ${displaySize.width}x${displaySize.height}`;
      if (id !== displayId) {
        wanted = null;
        askedAt = null;
        clearTimeout(settle);
      }
      displayId = id;
      display = displaySize;
    },
  };
}
