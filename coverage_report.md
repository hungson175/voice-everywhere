# Coverage — Voice Everywhere 2.1.0
Last updated: 2026-12-09 21:24 +07

- Target declared before tests: >=90% line coverage of new transport logic.
- Command: `npm run test:coverage` (Node v22.17.1 native V8 test coverage).
- Unit + protocol integration: **188 passed, 0 failed, 0 skipped**.
- `ui/soniox-audio.js`: **98.89% lines / 94.55% branches / 84.62% functions**.
- `ui/stt.js`: **95.31% lines / 86.21% branches / 92.31% functions**.
- All loaded covered production modules: **95.29% lines / 84.15% branches / 90.91% functions**.
- This is not whole-app coverage: main/preloads and DOM renderers are not instrumented by Node. The transport's uncovered UMD line is the browser-global branch, exercised by real-Electron tests outside these counters. Other gaps include exceptional node/socket cleanup and unused default callbacks. No pre-change coverage baseline was measured; no coverage-drop claim is made.
- Real Electron offline lifecycle: `xvfb-run -a npm run e2e:offline`; 5 passed, 0 failed; replayed provider events, real Web Audio/MediaRecorder and IPC insertion interception. See release report for final outcome.
- Approved live Soniox: two 8-second sessions, correct empty-text EOS, both finished with non-empty transcript. Opus: 17,013 audio bytes / 7,980 ms processed / 353 ms after EOS. PCM: 253,952 bytes / 7,936 ms / 353 ms. No retries or other paid providers used. Not an accuracy benchmark or 5G test.
- macOS installation, OS paste and permission persistence remain unverified; Mac is offline.
- Detailed report: [2.1.0](docs/releases/2.1.0-opus.html). Retained run evidence: `/tmp/voice-everywhere-opus-20261209/evidence/`.
