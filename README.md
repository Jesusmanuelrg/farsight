<p align="center">
  <img src="assets/icon.png" width="96" alt="Farsight icon">
</p>

<h1 align="center">Farsight</h1>

<p align="center">
  OpenAI's Skydive on your Mac, from Meta Ray-Ban Display.
</p>

<p align="center">
  30 fps &nbsp;·&nbsp; zoom and pan that follow your hand &nbsp;·&nbsp; no phone app
</p>

<br>

Your Mac shows up in the glasses. You talk, and Skydive hears you as if you were at the desk. The Neural Band is the controller.

<br>

![Farsight architecture](assets/architecture.png)

## The hard part

The glasses get about 500 kbps, and Skydive has no API.

So the video path was rebuilt for a link that small, and your voice reaches the Mac as a microphone that does not exist. The first version ran at 1 fps. This one runs at 30.

## Smooth under your hand

Zoom and pan used to wait for the Mac. Each one started a new capture, and the picture caught up a moment later.

Now the glasses move the picture themselves the moment your hand moves, and the Mac's next frame confirms it. The Mac captures the whole display once and cuts the view out of it, so a new view costs one frame. On the Mac that frame is ready about 5 ms after the command.

A picture that stops changing keeps being refined until small text is sharp. And when the glasses and the Mac share a network, the video can skip the tunnel and go straight between them.

## The band

A web page gets six signals from the Neural Band today. Farsight builds eight commands from them. The band can sense far more than it sends.

![What the Neural Band could do](assets/band.png)

## Next

- An assistant in the middle that you talk to like a person, and that runs Skydive for you.
- More gestures, when the band opens to developers.

## How it fits together

```
glasses (web page)  <── WebSocket ──>  bridge (Bun)  <── stdio ──>  mac-helper (Swift)
```

- `mac-helper` captures the screen with ScreenCaptureKit, encodes H.264 with VideoToolbox, reads Skydive's state from its Session menu and presses the items in it.
- `bridge` serves the page, relays video and commands, and plays the wearer's voice into a virtual microphone with ffmpeg.
- `glasses` decodes with WebCodecs, records the microphone, and turns Neural Band input into commands.
- `shared/protocol.ts` is the contract between the three.

The helper runs only while a pair of glasses is connected, and the page lets go of its connection when it goes out of sight.

The helper captures the whole display once and cuts the view out of it, so a zoom or a pan is one more frame, not a new capture. Each frame says which crop it shows (`shared/view.ts`). Swipes change the zoom and the display, and a pinch held and moved pans a zoomed view. The picture moves with the hand at once, and the Mac's next frame confirms it. A picture that has stopped changing is sent again until the encoder has nothing left to add, which is what makes small text sharp.

When the glasses and the Mac are on one network, the video can skip the tunnel. The glasses offer a WebRTC data channel with no servers, the bridge answers over the WebSocket (`bridge/src/direct.ts`, with werift), and while the channel is open the same video messages go there. The WebSocket stays for everything else, and carries the video again the moment the channel is gone.

A link that carries less than the video would show a picture that runs later and later. The glasses see it in the age of the frames and say so. The bridge then holds the video until all that was queued has arrived, lowers the bitrate, and starts again with a fresh picture. Each time the glasses fall behind the bitrate drops by about a third, down to 100 kbps. After 20 seconds without it, it climbs back in small steps to the configured one.

## Requirements

- macOS 14 or later, with the Swift toolchain
- [Bun](https://bun.sh) 1.3 or later
- ffmpeg
- [BlackHole 2ch](https://github.com/ExistentialAudio/BlackHole), the virtual microphone
- Skydive, open on the Mac
- Meta Ray-Ban Display with Developer Mode, to add a web app by address
- An HTTPS address that reaches the bridge, for example a Cloudflare Tunnel

## Run

```bash
bun install
bun run build
ACCESS_KEY=$(openssl rand -hex 16) bun start
```

The bridge prints the address with its key. Put your tunnel in front of port 8790 and open `https://your-host/?k=<key>` as a web app on the glasses.

macOS asks for two permissions for the app that starts the bridge. Screen Recording shows the screen. Accessibility drives Skydive.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACCESS_KEY` | random at each start | Whoever has it sees the screen and can talk to Skydive |
| `PORT` | `8790` | Port of the bridge |
| `HOST` | `127.0.0.1` | Interface the bridge listens on |
| `VOICE_DEVICE` | `BlackHole 2ch` | Audio device the voice is played into |
| `HELPER` | the release build of `mac-helper` | Helper to run. `bun run dev` uses a fake one with a test picture |
| `DIRECT` | on | `0`: never answer the glasses' offer of a direct path. All video stays on the WebSocket |
| `VIDEO_BITRATE` | `350000` | Bits per second of the screen. A still picture is refined until it is sharp, and this sets how fast |

## Checks

```bash
bun test bridge
bun run typecheck
bun mac-helper/check/check.ts
bun mac-helper/check/steps.ts
bun mac-helper/check/second-helper.ts
bun mac-helper/check/sharp.ts
bun bridge/dev/screen-check.ts
```

The first two need no permissions. The `mac-helper/check` scripts run the real helper and capture the screen for a few seconds. `sharp.ts` opens a page of 11 point text, moves the view onto it and reports how fast the stream makes it readable, with pictures. `screen-check.ts` runs a bridge of its own with the real helper and reports the frame rate, the frame sizes, the age of a frame on arrival, and how long a zoom and a pan take to show.

`/gestures?k=<key>` on the glasses shows every input event the Neural Band delivers to a page. `/probe?k=<key>` reports what the glasses offer for a direct path, whether a channel to the Mac opens, and what it and the tunnel carry. Both write to the bridge's log, as does the viewer: every five seconds of video it logs the frame count and the age of the frames, after a zoom or a pan the time until the Mac showed it, and the battery level whenever it changes, with the minutes the level before it lasted. The bridge logs every change of the bitrate.

## Security

The access key is the only thing between the internet and your screen, so treat the address like a password. The bridge listens on the Mac itself and expects a tunnel that adds TLS. For the direct path it also opens a UDP port on the local network for each offer. The offer comes over the WebSocket, so only a page with the key can make one, and the channel is encrypted to the certificate named in it. During a talk the Mac's input device is the virtual microphone, and it is put back when the talk ends, also after a crash.

## Limits

- Skydive has no API. The helper presses items in its English Session menu, so a Skydive update can break it.
- One viewer talks at a time.
- When a display is plugged in, unplugged or rearranged, the helper restarts and the picture comes back a moment later.

<br>

<p align="center">
  <sub>Independent project. Not affiliated with OpenAI, Meta or EssilorLuxottica.</sub>
</p>
