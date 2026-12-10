# Voice Everywhere maintainer guide

Last updated: 2026-12-10 10:13 +07

For agents and contributors. For the product overview and quick start, see the [README](../README.md).

- [C4 architecture](architecture.md): Context, Containers and Components.
- [Implementation notes](../lt-memory/architecture.md), [pitfalls](../lt-memory/pitfalls.md) and [UI specification](../lt-memory/ui-ux.md).
- [2.1.0 release evidence](releases/2.1.0-opus.html) and [coverage report](../coverage_report.md).

## Build and test

```bash
npm install
npm start
npm test    # unit tests, no live providers
npm run test:coverage
npm run e2e:offline  # real Electron + fake mic, offline STT replay; Linux: prefix xvfb-run -a
```

`npm run e2e` launches the real Electron app with fake microphone audio and live providers; it requires keys/network and is not an offline test.

For a manual macOS directory build, use `CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --dir` to avoid code-signing discovery hangs. The current `install.sh` expects `dist/mac-arm64`, so its automatic installation path targets Apple Silicon; Intel packaging/installation needs an appropriate build path.

## Tech Stack

- **Electron** — Tray + BrowserWindow
- **Soniox / Grok** — Real-time WebSocket STT (`stt-rt-v5` / `grok-voice-transcribe-2.0`)
- **DeepSeek** — Optional HTTP post-processing (configured default `deepseek-v4-flash`)
- **Web Audio API** — Microphone capture in renderer
- **AppleScript** — System-level text insertion via clipboard paste

## Setup and credential handling

Open the tray settings and enter your Soniox API key (the setup gate still requires Soniox even if you later select Grok). It is stored in plain JSON in the app's macOS user-data directory. An optional DeepSeek key can also be saved in settings.

For per-install keys, use a private, git-ignored project `.env` with `DEEPSEEK_VOICE_API_KEY` and/or `XAI_API_KEY`. Never commit its contents. The packaged build copies `.env` into app resources; protect the installed bundle and do not distribute a key-bearing build. Select the speech engine and output language in Settings. Clean Mode defaults off; Enter Mode defaults on. Review these settings before dictating into terminals or chat inputs.

## 2.1.0 — weak-uplink Soniox streaming

Soniox now defaults to **WebM/Opus at a requested 24 kbps**, using MediaRecorder in 200 ms slices, rather than 256 kbps raw PCM. The provider receives `audio_format: "auto"` without raw sample-rate/channel fields ([Soniox audio formats](https://docs.soniox.com/stt/rt/real-time-transcription#audio-formats)). The STT model and text-processing pipeline are unchanged.

- Both Soniox formats use a byte-ordered FIFO and a bounded native WebSocket buffer (about 0.25–0.5 s of target-rate audio). A visible warning starts above ~3 s of estimated backlog; at ~20 s (or 640 KB) the mic stops and queued audio is discarded, with no automatic reconnect. Opus seconds are estimates from the requested bitrate, not provider progress measurements.
- Stop does not flush queued audio. It discards locally queued bytes, closes capture, and reports approximate discarded seconds. A small already-native tail can still drain because `WebSocket.close()` cannot purge it. This avoids minutes of post-stop transcription, not all possible network delay.
- Unsupported encoders select PCM. Encoder construction/start/runtime failure or a clear provider format refusal retries once on a **fresh PCM session**, sticky until the bar reloads. No format fallback for auth, rate limits, permission denial, plain network drops, or user Stop. Runtime fallback warns you to repeat unfinished speech; it does not replay or mix formats.
- **One-step rollback:** stop the mic, select **Settings → Soniox Audio → Raw PCM**, then start again. Backlog protection stays on. Change back to Compressed to use Opus; after an automatic fallback, relaunch the app to clear its session-wide Raw preference.
- Review follow-up: drop notices are consumed per Stop and cleared after reconnect; provider-error fallback uses explicit decode/format phrases; 1003/1007 close fallback is allowed only before the first provider reply. Automatic Raw downgrade stays visible until restart; manual Raw is not labelled an encoder failure.
- Grok remains PCM. Its relay is still unbounded, so this fix does not remove Grok weak-uplink lag. [Its streaming reference](https://docs.x.ai/developers/rest-api-reference/inference/speech-to-text) documents raw Opus **packets**, not the WebM container produced by MediaRecorder, so this WebM path must not be sent to Grok.

### Update on the Mac

```bash
git pull --ff-only && ./install.sh
```

`install.sh` updates resources in place when the installed `.install-receipt` Electron version matches the build's Electron version. That path preserves the existing executable and is intended to preserve mic/Accessibility permissions. This release changes no locked Electron dependency (only the app version). If the receipt is missing or versions differ, the script replaces the bundle and macOS may require permissions again. Do not manually replace the bundle if you want the in-place path. Mac installation and permission retention must still be checked on the actual Mac.
