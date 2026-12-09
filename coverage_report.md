# Coverage — Voice Everywhere 2.1.0
Last updated: 2026-12-09 21:48 +07

- Target declared before tests: >=90% line coverage of new transport logic.
- Command: `npm run test:coverage` (Node v22.17.1 native V8 test coverage).
- Unit + protocol integration: **205 passed, 0 failed, 0 skipped**.
- `ui/soniox-audio.js`: **98.89% lines / 94.55% branches / 84.62% functions**.
- `ui/stt.js`: **96.04% lines / 88.54% branches / 92.45% functions**.
- All loaded covered production modules: **95.49% lines / 84.83% branches / 90.96% functions**.
- This is not whole-app coverage: main/preloads and DOM renderers are not instrumented by Node. The transport's uncovered UMD line is the browser-global branch, exercised by real-Electron tests outside these counters. Other gaps include exceptional node/socket cleanup and unused default callbacks. No pre-change coverage baseline was measured; no coverage-drop claim is made.
- Real Electron offline lifecycle: `xvfb-run -a npm run e2e:offline`; 7 passed, 0 failed; replayed provider events, real Web Audio/MediaRecorder and IPC insertion interception. See release report for final outcome.
- Approved live Soniox: two 8-second sessions, correct empty-text EOS, both finished with non-empty transcript. Opus: 17,013 audio bytes / 7,980 ms processed / 353 ms after EOS. PCM: 253,952 bytes / 7,936 ms / 353 ms. No retries or other paid providers used. Not an accuracy benchmark or 5G test.
- macOS installation, OS paste and permission persistence remain unverified; Mac is offline.
- Detailed report: [2.1.0](docs/releases/2.1.0-opus.html). Retained run evidence: `/tmp/voice-everywhere-opus-20261209/evidence/`.

## Independent-review follow-up
- Stand-in review of `8170c05` requested F1 notice lifecycle, F2 explicit provider phrases, and F3 pre-first-reply close fallback. Regression tests failed first (12 protocol cases and 3 Electron cases), then all passed after fixes.
- Removed the impossible pre-open 1003/1007 test and production path. A realistic pre-open 1006 test now checks transient failure, no downgrade and full cleanup.
- Also fixed the stale Restarting label and strengthened settings→bar propagation / compressed init model, hints, endpoint and context assertions.
- New counters exceed prior release: STT lines 95.31% → 95.99%; loaded-module lines 95.29% → 95.48%. Transport unchanged at 98.89%. Buffer bounding is modeled by the dedicated AudioUplink tests; fake session sockets do not simulate bufferedAmount growth.
- Evidence for this round: `/tmp/voice-everywhere-opus-20261209/evidence/review-fixes/{red-protocol.log,red-e2e.log,green-protocol.log,green-e2e.log,coverage.log}`. No additional paid tests were run; the original two acceptance results above remain transport evidence, not a new provider-error smoke.
- Independent re-review passed at `455c7df`; Mac install remains pending. Nominal-bitrate Opus backlog estimates (optional F4) are unchanged.

## Optional R1/R3 polish after PASS
- R1 now asserts dismissal within 1000 ms and no autoHide timer, for both hotkey and X. The tightened test was run against an isolated `8170c05` source archive and failed at the 1000 ms deadline; scratch source was removed after the run. It passes against the fixed code. The original 10-second wait was not a discriminating regression test.
- R3 adds a queryable automatic-downgrade notice and restores it after connect/reconnect and after backlog warnings clear. Electron tests inject an encoder-constructor failure, verify visible Raw-until-restart status, exercise reconnect/recovery/next-session, and verify manual Raw does not falsely claim unavailable compression.
- Evidence: `/tmp/voice-everywhere-opus-20261209/evidence/polish/` (red-r1-against-8170c05.log, red-notice-unit.log, red-notice-e2e.log, green-notice-unit.log, green-e2e.log, coverage.log). No paid calls or Mac install.
- R2/R4 left as reviewed: conservative any-reply downgrade guard and cosmetic terminal-error drop wording unchanged. Transport remains at 98.89% lines; latest STT lines 96.04%, loaded-module lines 95.49%.
