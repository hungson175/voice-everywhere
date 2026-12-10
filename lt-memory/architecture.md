# Architecture

For system diagrams and component boundaries, see the [C4 architecture](../docs/architecture.md).

## Overview

Voice Everywhere is a global voice input app for macOS. It converts speech to text and inserts text at the system cursor position — any app, any editable field.

## Sibling Projects

| Project | Path | Purpose |
|---------|------|---------|
| **voice-vs-extension** | `/Users/sonph36/tools/voice-vs-extension` | VS Code extension (VVoice). **Reference for pipeline code — nearly identical, adapt as needed.** |
| **voice-terminal** | `/Users/sonph36/tools/voice-terminal` | Kitty terminal Electron menubar app. **Reference for UI/UX — same pattern, discard terminal-specific features.** |

## Pipeline Flow

```
Microphone (Web Audio API / MediaDevices.getUserMedia)        ─┐
    ↓                                                           │ MicStreamSTT (ui/stt.js)
Renderer capture (Soniox: WebM/Opus 24kbps default, PCM fallback; Grok: PCM)              ─┘
    ↓
STT engine (Settings → Speech Engine):
  • Soniox — bounded FIFO → direct WebSocket, stt-rt-v5, endpoint detection    (ui/stt.js SonioxSTT)
  • Grok   — IPC → main-process relay → wss://api.x.ai/v1/stt   (ui/grok-stt.js, electron/grok-relay.js)
    ↓
Token/piece accumulation (interim + final)
    ↓
Stop Word Detector ("thank you")
    ↓
DeepSeek post-step (translate / Clean Mode, optional)
    ↓
Insert at cursor, or open the disposable in-app scratchpad when no input is focused

A dropped connection reconnects with bounded backoff (ui/reconnect-policy.js).
```

Pipeline code is nearly identical to voice-vs-extension. The only difference is the final step: system-level text insertion instead of `terminal.sendText()`.

## Reference Files from voice-vs-extension (pipeline logic)

The pipeline logic is nearly identical. Reference these files and adapt for standalone Electron context:

- `src/audio/recorder.ts` — SoX audio capture (nearly identical)
- `src/stt/soniox.ts` — Soniox WebSocket client (nearly identical)
- `src/stt/context.ts` — Context/terms builder (nearly identical)
- `src/detection/stopword.ts` — Stop word detection (nearly identical)
- `src/pipeline.ts` — Orchestration (adapt: replace terminal sender with system text insertion)

Discard (VS Code specific, not applicable):
- `src/extension.ts`, `src/terminal/sender.ts`, `src/terminal/selector.ts`, `src/ui/statusbar.ts`

## Reference Files from voice-terminal (UI/UX)

Reference and adapt (discard terminal-specific features like terminal dropdown and preview):
- `ui/index.html` — Main UI layout (remove terminal dropdown)
- `ui/styles.css` — Apple system design styling
- `ui/setup.html` — First-run API key entry
- `electron/main.js` — Menubar app setup
- `electron/preload.js` — Context bridge
- `electron/credentials.js` — Keychain storage

## Key Differences from Sibling Projects

| Aspect | voice-vs-extension | voice-terminal | voice-everywhere |
|--------|-------------------|---------------|-----------------|
| Scope | VS Code only | Kitty terminal only | System-wide (any app) |
| Text insertion | `terminal.sendText()` | `kitty @ send-text` | System-level (clipboard paste / AppleScript) |
| Terminal context | None | Last 100 lines from Kitty | None |
| UI | VS Code status bar | Electron menubar popup | Electron menubar popup (same as voice-terminal) |
| Activation | VS Code keybinding | Click tray icon | Click tray icon |
| Config | VS Code settings + SecretStorage | config.json + Keychain | config.json + local credentials JSON |

## Text Insertion (the main engineering challenge)

Must insert text at cursor position in ANY app. Possible approaches on macOS:
- **Clipboard paste**: Copy to clipboard, simulate Cmd+V — most reliable
- **AppleScript**: `osascript -e 'tell application "System Events" to keystroke "text"'`
- **CGEvent API**: Low-level keyboard event simulation (Swift/Objective-C)
- **Accessibility API**: Find focused text field and insert directly

Requires macOS Accessibility permissions.

When Accessibility confirms that the focused element is not editable, or that
there is no focused element, the app opens its disposable scratchpad with the
transcript prefilled. Closing it does not save or create a file. An uncertain
Accessibility result that remains uncertain after one retry also opens the scratchpad.
The transcript stays on the clipboard in these cases.

## External Services

### Grok Voice Transcribe 2.0 (xAI)
- WebSocket: `wss://api.x.ai/v1/stt?model=grok-voice-transcribe-2.0&encoding=pcm&sample_rate=16000&interim_results=true&endpointing=300&keyterm=…`
- Auth: `Authorization: Bearer $XAI_API_KEY` header — only possible from main (Node WebSocket), never from the renderer
- Ready when the server sends `transcript.created`; transcripts arrive as `transcript.partial`
- Design and protocol notes were learned from `~/dev/coding-agents/AI-teams-controller` (`lt-memory/voice-pipeline.md`)

### Soniox STT
- WebSocket: `wss://stt-rt.soniox.com/transcribe-websocket`
- Model: `stt-rt-v5`
- Format: WebM/Opus by default, or 16 kHz mono signed 16-bit PCM (`pcm_s16le`)
- Protocol: First message = JSON config, then binary audio frames ONLY
- Language hints: `["vi", "en"]` (soft bias only — no `language_hints_strict` for mixed vi/en speech)

### Native Soniox translation
- One-way config: `{type: "one_way", target_language: "en"}` or `"vi"`
- The WebSocket returns original and translated tokens together; separate them with `translation_status`
- Soniox has no documented configuration switch that guarantees filler/disfluency removal

## Soniox weak-uplink transport (2.1.0, 2026-12-09)

`ui/soniox-audio.js` owns the FIFO and format choice; `ui/stt.js` owns a fresh
MediaRecorder per Opus session (WebM, 24 kbps requested, 200 ms timeslice).
Opus uses Soniox `audio_format: auto`, without sample_rate or num_channels.
Raw PCM still uses the config's 16 kHz mono pcm_s16le. Both go through the same
backpressure guard: ~3 s warning, >=20 s estimated backlog or >640 KB stops
capture, drops the FIFO, and reports a definite error (no reconnect). Native
sends are byte-ordered fragments gated at 0.25 s, so close cannot leave minutes
in the browser queue. Opus backlog seconds are byte/rate estimates, not timestamps.

The `sonioxAudioFormat` localStorage preference is compressed by default; Raw is
the rollback. Encoder failure or explicit provider format rejection restarts a
fresh PCM session once and stays Raw until renderer reload, even across engine
switches. No fallback on plain 1006/auth/rate/permission/Stop. Runtime fallback
warns to repeat unfinished speech. Grok wire audio stays PCM; xAI's Opus input is
raw packets rather than WebM. See the [maintainer guide](../docs/maintainer-guide.md) for validation and release instructions.
