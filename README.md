# Voice Everywhere

Last updated: 2026-12-10 10:13 +07

**Dictate into any Mac app that accepts text.** Speak into Voice Everywhere and it puts the text where you’re typing: Notes, Slack, your editor, or the terminal.

![Voice Everywhere dictation bar](assets/screenshot.jpg)

## How it works

1. Put the cursor where you want the text, then press **Ctrl+Option+Cmd+V** to start listening.
2. Speak and say **“thank you”** to insert the text. If there’s no editable field, it opens a temporary scratchpad instead.
3. Press the shortcut again to stop listening. Turn off **Enter Mode** in Settings if you want to paste without pressing Enter.

Soniox is the default and sends compressed audio to work better on slow connections. In **Settings → Soniox Audio** you can switch back to **Raw PCM**. You can also use Grok for transcription or enable optional translation and cleanup.

## Install

On an **Apple Silicon Mac** with Node.js:

```bash
git clone https://github.com/hungson175/voice-everywhere.git
cd voice-everywhere && bash install.sh
```

Open the app from **Applications**, enter your Soniox API key in the menu bar settings, and grant **Microphone** and **Accessibility** when prompted. To update, run `git pull --ff-only && ./install.sh` from the same folder.

[Contributor and agent docs](docs/maintainer-guide.md) · MIT
