// The direct path, glasses side. See DIRECT in protocol.ts.
// Offers the bridge a peer connection with no servers and a data channel on it. The offer and the answer travel
// on the WebSocket. When the channel opens, the bridge sends the video there. When it does not, or closes,
// nothing changes for the wearer: the video is on the WebSocket.
import { DIRECT } from "./protocol.js";

const RETRY_MS = 30_000;

// What a connection settled on, for the log: the kinds of the two addresses, and the round trip between them.
export async function pathOf(pc) {
  const stats = await pc.getStats();
  let pair = null;
  stats.forEach((entry) => {
    if (entry.type === "candidate-pair" && entry.nominated && entry.state === "succeeded") pair = entry;
  });
  if (!pair) return "no pair";
  const kind = (id) => `${stats.get(id)?.candidateType ?? "?"}/${stats.get(id)?.protocol ?? "?"}`;
  return `${kind(pair.localCandidateId)} to ${kind(pair.remoteCandidateId)}, round trip ${Math.round((pair.currentRoundTripTime ?? NaN) * 1000)} ms`;
}

// An offer with its candidates in it, since there is one message for it.
export async function offerOf(pc) {
  await pc.setLocalDescription(await pc.createOffer());
  if (pc.iceGatheringState !== "complete") {
    await new Promise((resolve) => {
      pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && resolve());
      setTimeout(resolve, 2000);
    });
  }
  return pc.localDescription.sdp;
}

// send(msg): to the bridge. frame(data): one video message. report(line): to the bridge's log.
export function createDirect({ send, frame, report }) {
  let pc = null;
  let retry = 0;

  function close() {
    clearTimeout(retry);
    pc?.close();
    pc = null;
  }

  async function start() {
    close();
    if (typeof RTCPeerConnection === "undefined") return report("direct: this browser has no RTCPeerConnection");
    const mine = (pc = new RTCPeerConnection({ iceServers: [] }));
    const startedAt = performance.now();
    const channel = mine.createDataChannel(DIRECT.video, { ordered: true });
    channel.binaryType = "arraybuffer";
    channel.onmessage = (event) => frame(event.data);
    channel.onopen = async () => report(`direct: open after ${Math.round(performance.now() - startedAt)} ms, ${await pathOf(mine)}`);
    // The bridge may not have noticed yet, and would go on sending into a path that carries nothing.
    const over = (why) => {
      if (pc !== mine) return;
      report(`direct: ${why}, video is on the tunnel`);
      send({ t: "rtc", sdp: null });
      close();
      retry = setTimeout(start, RETRY_MS);
    };
    channel.onclose = () => over("closed");
    mine.onconnectionstatechange = () => ["disconnected", "failed"].includes(mine.connectionState) && over(mine.connectionState);
    setTimeout(() => channel.readyState !== "open" && over(`not open within ${DIRECT.openWithinMs} ms`), DIRECT.openWithinMs);
    const sdp = await offerOf(mine);
    if (pc === mine) send({ t: "rtc", sdp });
  }

  return {
    start,
    close,
    // The bridge's answer.
    answer(sdp) {
      pc?.setRemoteDescription({ type: "answer", sdp }).catch((error) => report(`direct: the answer was refused: ${error}`));
    },
  };
}
