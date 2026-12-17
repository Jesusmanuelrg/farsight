import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { startBridge } from "./bridge.ts";

const port = Number(process.env.PORT ?? 8790);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`PORT is not a port number: ${process.env.PORT}`);
const helper = process.env.HELPER ?? join(import.meta.dir, "..", "..", "mac-helper", ".build", "release", "mac-helper");

// Whoever has the key sees the screen, so there is always one. ACCESS_KEY pins it across restarts.
const accessKey = process.env.ACCESS_KEY ?? randomBytes(16).toString("hex");

// The wearer's voice is played into this output device. Skydive listens on its input side.
const voiceDevice = process.env.VOICE_DEVICE ?? "BlackHole 2ch";

function voicePlayer(): string[] | undefined {
  const listing = Bun.spawnSync(
    ["ffmpeg", "-hide_banner", "-f", "lavfi", "-i", "anullsrc", "-t", "0.01", "-f", "audiotoolbox", "-list_devices", "true", "-"],
    { stderr: "pipe", stdout: "ignore" },
  );
  for (const line of listing.stderr.toString().split("\n")) {
    const [, index, name] = line.match(/\[(\d+)\]\s+(.+), \S+$/) ?? [];
    if (!index || name?.trim() !== voiceDevice) continue;
    // Small probe and no input buffering, so speech starts playing with the first chunks.
    return [
      "ffmpeg", "-hide_banner", "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0", "-fflags", "nobuffer",
      "-f", "webm", "-i", "pipe:0", "-f", "audiotoolbox", "-audio_device_index", index, "-",
    ];
  }
  return undefined;
}

const player = voicePlayer();
console.log(player ? `voice plays into ${voiceDevice}` : `no audio device named ${voiceDevice}, voice is off`);

const bitrate = process.env.VIDEO_BITRATE === undefined ? undefined : Number(process.env.VIDEO_BITRATE);
if (bitrate !== undefined && !(bitrate >= 50_000 && bitrate <= 5_000_000)) throw new Error(`VIDEO_BITRATE is not between 50000 and 5000000: ${process.env.VIDEO_BITRATE}`);

const bridge = startBridge({
  port,
  hostname: process.env.HOST,
  helper,
  accessKey,
  bitrate,
  direct: process.env.DIRECT !== "0",
  player,
  helperEnv: { VOICE_DEVICE: voiceDevice },
});
console.log(`bridge on http://localhost:${bridge.port}/?k=${accessKey}, helper ${helper}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await bridge.stop();
    process.exit(0);
  });
}
