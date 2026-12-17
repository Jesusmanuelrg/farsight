// The direct path, bridge side: answers the glasses' WebRTC offer and hands the bridge their video channel.
// werift is WebRTC in TypeScript, so the channel lives in this process, where the frames already are.
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { DIRECT, FRAME_PROBE, FRAME_PROBE_END } from "../../shared/protocol.ts";

type Peer = { pc: RTCPeerConnection; video: RTCDataChannel | null; stalledAt: number | null };

// changed(id): the client's video channel opened or closed, so its next frame must be a key frame.
export function createDirect(deps: { log: (line: string) => void; changed: (id: number) => void; stalledMs?: number }) {
  const stalledMs = deps.stalledMs ?? DIRECT.stalledMs;
  const peers = new Map<number, Peer>();

  function drop(id: number) {
    const peer = peers.get(id);
    if (!peer) return;
    peers.delete(id);
    const had = peer.video !== null;
    peer.video = null;
    void peer.pc.close().catch(() => {});
    if (had) deps.changed(id);
  }

  function probe(channel: RTCDataChannel) {
    const chunk = Buffer.alloc(DIRECT.chunkBytes, FRAME_PROBE);
    for (let sent = 0; sent < DIRECT.probeBytes; sent += chunk.length) channel.send(chunk.subarray(0, DIRECT.probeBytes - sent));
    channel.send(Buffer.from([FRAME_PROBE_END]));
  }

  function adopt(id: number, peer: Peer, channel: RTCDataChannel) {
    const opened = () => {
      if (peers.get(id) !== peer) return;
      if (channel.label === DIRECT.probe) return probe(channel);
      if (channel.label !== DIRECT.video) return;
      peer.video = channel;
      deps.log(`client ${id} takes video on the direct path`);
      deps.changed(id);
    };
    channel.stateChanged.subscribe((state) => {
      if (state === "open") return opened();
      if (state !== "closed" || peer.video !== channel) return;
      peer.video = null;
      deps.log(`client ${id} lost the direct path`);
      deps.changed(id);
    });
    if (channel.readyState === "open") opened();
  }

  return {
    // The answer to a client's offer, or null when there is none to give. A new offer replaces the client's connection.
    async answer(id: number, offer: string): Promise<string | null> {
      drop(id);
      // No servers at all: the only addresses offered are this Mac's own, so the path is direct or it is not there.
      const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
      const peer: Peer = { pc, video: null, stalledAt: null };
      peers.set(id, peer);
      pc.onDataChannel.subscribe((channel) => adopt(id, peer, channel));
      pc.connectionStateChange.subscribe((state) => {
        if ((state === "failed" || state === "closed") && peers.get(id) === peer) drop(id);
      });
      try {
        await pc.setRemoteDescription({ type: "offer", sdp: offer });
        await pc.setLocalDescription(await pc.createAnswer());
        return peers.get(id) === peer ? (pc.localDescription?.sdp ?? null) : null;
      } catch (error) {
        deps.log(`client ${id} sent an offer that cannot be answered: ${error}`);
        if (peers.get(id) === peer) drop(id);
        return null;
      }
    },

    // The client's open video channel, if it has one.
    video: (id: number) => peers.get(id)?.video ?? null,

    // To be asked once per frame: is the channel's queue over the limit? Over it for DIRECT.stalledMs, the channel
    // is given up: true, and the client's video is back on the WebSocket.
    stalled(id: number, over: boolean) {
      const peer = peers.get(id);
      if (!peer) return false;
      if (!over) peer.stalledAt = null;
      else if (peer.stalledAt === null) peer.stalledAt = performance.now();
      else if (performance.now() - peer.stalledAt > stalledMs) {
        deps.log(`client ${id} is stalled on the direct path. Back to the WebSocket`);
        drop(id);
        return true;
      }
      return false;
    },

    drop,
    stop() {
      for (const id of [...peers.keys()]) drop(id);
    },
  };
}
