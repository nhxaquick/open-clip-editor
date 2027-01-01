# Gaming Clipper Workflow Guide (YouTube & Twitch)

Portable setup & one-command workflow for **1080p 60fps** TikTok & YouTube Shorts gaming clips from **any YouTube or Twitch video/VOD** using **TinyASR** + **OpenClip**.

## 1. Setup on Any New PC / Mac

Requirements: **Node.js 24 LTS**, **Python 3.12** (or `uv`), **FFmpeg full build** (with `libass`), and **Git**.

### macOS
```bash
brew install git node@24 uv ffmpeg-full
export PATH="$(brew --prefix node@24)/bin:$(brew --prefix ffmpeg-full)/bin:$PATH"

npm ci --cache .cache/npm
npm run setup
npm run setup:faces
npm run build
```

## 2. Start the Local Server

```bash
export PATH="/opt/homebrew/opt/ffmpeg-full/bin:$PATH"
npm start
```

Open **http://localhost:5173** in your browser.

## 3. One-Command Agent / CLI Workflow

Run the automated clipper on any **YouTube** or **Twitch** video/VOD:

```bash
# YouTube example
npm run auto-clip -- "https://www.youtube.com/watch?v=VIDEO_ID" --count 15

# Twitch example
npm run auto-clip -- "https://www.twitch.tv/videos/2973393374" --count 15
```

Optional flags:
- `--count 15`: Number of top moments to render (max `30` per job)
- `--cam 0.01,0.04,0.27,0.31`: Facecam box `[x, y, w, h]` (default: top-left; for bottom-right use `0.74,0.65,0.26,0.27`)
- `--port 5173`: Server port

### Default Output Spec
- **Transcription:** `TelegramMessenger/TinyASR` (`tinyasr.wasm`, ~36 MB, fast CPU)
- **Filter:** Active gameplay (`action >= 1.8`) + active speech (`>= 18` words) + reaction loudness (`>= 2.8x`) — skips music-only and silent clips
- **Layout:** `1080×1920` (9:16), fixed `60fps`, Camera on top (`34%`) + Center-cropped Gameplay (`66%`)
- **Captions:** Bold Pop `Anton` English captions on the seam (`y = 0.34`, uppercase white + `#ffe600` highlight)
- **Output folder:** `~/Downloads/clips-<channel>-<id>/` (1 stream = 1 numbered folder)
