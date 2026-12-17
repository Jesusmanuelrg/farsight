<p align="center">
  <img src="assets/icon.png" width="96" alt="Farsight icon">
</p>

<h1 align="center">Farsight</h1>

<p align="center">
  OpenAI's Skydive on your Mac, from Meta Ray-Ban Display.
</p>

<p align="center">
  30 fps &nbsp;·&nbsp; 75 ms &nbsp;·&nbsp; no phone app
</p>

<br>

Your Mac shows up in the glasses. You talk, and Skydive hears you as if you were at the desk. The Neural Band is the controller.

<br>

![Farsight architecture](assets/architecture.png)

## The hard part

The glasses get about 500 kbps, and Skydive has no API.

So the video path was rebuilt for a link that small, and your voice reaches the Mac as a microphone that does not exist. The first version ran at 1 fps. This one runs at 30.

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

The helper runs only while a pair of glasses is connected.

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
| `VIDEO_BITRATE` | `350000` | Bits per second of the screen. A still picture is refined until it is sharp, and this sets how fast |

## Checks

```bash
bun test bridge
bun run typecheck
bun mac-helper/check/check.ts
bun mac-helper/check/steps.ts
bun mac-helper/check/second-helper.ts
```

The first two need no permissions. The `mac-helper/check` scripts run the real helper and capture the screen for a few seconds.

`/gestures?k=<key>` on the glasses shows every input event the Neural Band delivers to a page.

## Security

The access key is the only thing between the internet and your screen, so treat the address like a password. The bridge listens on the Mac itself and expects a tunnel that adds TLS. During a talk the Mac's input device is the virtual microphone, and it is put back when the talk ends, also after a crash.

## Limits

- Skydive has no API. The helper presses items in its English Session menu, so a Skydive update can break it.
- One viewer talks at a time.
- A display plugged in after the helper started is not seen until the next connection.

<br>

<p align="center">
  <sub>Independent project. Not affiliated with OpenAI, Meta or EssilorLuxottica.</sub>
</p>
