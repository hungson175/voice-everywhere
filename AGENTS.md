# AGENTS.md

## What Is This

Global voice input app for macOS. Speech-to-text → insert text at cursor position in ANY app (VS Code, terminal, browser, notes, etc.). Electron menubar app.

**Pipeline code**: Reference voice-vs-extension (`/Users/sonph36/tools/voice-vs-extension`) — nearly identical logic, adapt as needed for standalone Electron context.
**UI/UX**: Reference voice-terminal (`/Users/sonph36/tools/voice-terminal`) — same menubar app pattern, but discard terminal-specific features.

## Commands

```bash
# Tests
npm test                          # unit tests (no network)
npm run e2e                       # real app + fake mic + live Soniox/Grok (needs keys, network)

# Build & install
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --dir
cp -R dist/mac-arm64/Voice\ Everywhere.app /Applications/

# Dev
npm install                       # Install dependencies
npm start                         # Launch Electron app (dev mode, opens DevTools)
```

## Architecture

```
Mic (Web Audio) → STT engine (Soniox default | Grok), transcription-only → Stop Word ("thank you") → DeepSeek v4-flash post-step (translate to output target language if set + Clean-Mode rewrite) → Insert at cursor
```

- **Runtime**: Electron (Tray + BrowserWindow, NOT `menubar` package)
- **Audio**: Web Audio API in renderer (MediaDevices.getUserMedia), NOT SoX
- **STT**: switchable per device (Settings → Speech Engine, localStorage `sttEngine`). Soniox (`stt-rt-v5`, direct WebSocket from the bar, endpoint detection on) is the default; Grok Voice Transcribe 2.0 goes through the main-process relay `electron/grok-relay.js` (key `XAI_API_KEY` in `.env`, never sent to the renderer). Both engines share `MicStreamSTT` (`ui/stt.js`).
- **Text insertion**: System-level (clipboard paste / AppleScript) — the main engineering challenge
- **Credentials**: Soniox key in `credentials.json` (Electron user data); `DEEPSEEK_VOICE_API_KEY` and `XAI_API_KEY` in the git-ignored project `.env` (copied into the app by `install.sh`)

Read [lt-memory/architecture.md](lt-memory/architecture.md) for full details, sibling project comparison, and reference guidance.

## Key Conventions

- Pipeline modules (recorder, Soniox, stopword) are based on voice-vs-extension — reference and adapt, don't blindly copy. Discard VS Code-specific and LLM-correction code.
- UI: DM Sans + JetBrains Mono typography, glass morphism cards, CSS custom properties (see lt-memory/ui-ux.md)
- No terminal context or terminal selector — unlike voice-terminal, this app has no knowledge of what's in the terminal
- Config stored in `config.json`, not hardcoded

## Pitfalls

- Soniox: First WebSocket message = JSON config, then ONLY binary. Sending JSON after config crashes silently.
- Soniox endpoint detection sends the command ~0.5 s after speech ends (was ~6 s). It adds a final `<end>` token in the same message as the stop word — drop whole-token `<…>` markers or nothing is ever sent. Rollback: `"enable_endpoint_detection": false` in `config.json`.
- A dropped STT connection must reconnect (bounded backoff) and the bar must never show LISTENING unless the engine is live. See `ui/reconnect-policy.js`.
- Soniox translation terms: `[{source, target}]` array, NOT `{key: value}` map.
- Soniox native translation returns original and translated tokens in one stream; separate them using `translation_status` or text will be duplicated.
- Build: Must use `CSC_IDENTITY_AUTO_DISCOVERY=false` — without it, electron-builder hangs on code signing.
- Resend button was removed — clicking UI buttons steals focus from the target app, defeating the purpose of text insertion. Only non-focus-stealing actions (copy to clipboard) belong in the UI.
- Text insertion contract: a confirmed editable AX target receives Cmd+V and the old clipboard is restored. A confirmed non-editable target, no focused element, or AX result that remains uncertain after one retry opens the disposable in-app scratchpad while keeping the transcript on the clipboard. Closing the scratchpad never saves or creates a file. Enter-mode runs only on confirmed editable targets.

Read [lt-memory/pitfalls.md](lt-memory/pitfalls.md) before modifying tricky areas.

## Documentation

Keep the README for people: what the app does and a quick start. Put detailed build, test, and design notes in the [maintainer guide](docs/maintainer-guide.md) and [C4 architecture](docs/architecture.md), not in the README.

## Long-Term Memory

`lt-memory/` uses progressive disclosure — this file stays short with summaries, detail files are read on-demand:

- **[architecture.md](lt-memory/architecture.md)** — Full pipeline, sibling project comparison, what to copy from where, external services
- **[ui-ux.md](lt-memory/ui-ux.md)** — Complete UI spec: menubar popup layout, visual states, design tokens, adaptations from voice-terminal
- **[pitfalls.md](lt-memory/pitfalls.md)** — Known gotchas for Soniox, audio capture, and Electron

## Status

- **Phase**: Complete — app built, installed, and running
- **GitHub**: `hungson175/voice-everywhere` (main branch)
