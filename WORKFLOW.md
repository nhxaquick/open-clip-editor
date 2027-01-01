# OpenClip Agent & First-Startup Guide

Portable setup, worker verification, and agent workflow for **1080p 60fps** TikTok & YouTube Shorts gaming clips from **YouTube**, **Twitch**, or **Kick** using **TinyASR / Whisper** + **OpenClip**.

---

## 1. First-Time Setup (New Machine)

Requirements: **Node.js 20.19+ (24 LTS recommended)**, **Python 3.11–3.13** (or `uv`), **FFmpeg full build** (with `libass` / `ass` filter), and **Git**.

### macOS
```bash
brew install git node@24 uv ffmpeg-full
export PATH="$(brew --prefix node@24)/bin:$(brew --prefix ffmpeg-full)/bin:$PATH"

npm ci --cache .cache/npm
npm run setup
npm run setup:faces
npm run build
```

> **macOS FFmpeg note:** Always put `$(brew --prefix ffmpeg-full)/bin` (`/opt/homebrew/opt/ffmpeg-full/bin`) first on `PATH` before starting OpenClip or running `ffmpeg`/`ffprobe`. Standard Homebrew `ffmpeg` may lack `libass` (`No such filter: 'ass'`).

### Verify Workers (`tinyasr` + `small` / `small.en`)
```bash
# 1. TinyASR worker (~39 MB, fast CPU)
ls -lh .cache/tinyasr/   # en-ru-uk.tzf, silero_vad.onnx, tinyasr.wasm

# 2. Whisper small / small.en worker (.venv faster-whisper)
.venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('small', device='cpu', compute_type='int8', download_root='.cache/huggingface/hub', local_files_only=True); print('small OK')"
```

---

## 2. Start the Local Server

```bash
export PATH="/opt/homebrew/opt/ffmpeg-full/bin:$PATH"
npm start
```

Server runs at **http://localhost:5173**. Quick health check:
```bash
curl -s http://localhost:5173/api/health
# Expect: "pythonReady": true, "faceTrack": true
```

---

## 3. Agent Clipping Workflow (1080p 60fps Split + Effects)

When an agent is asked to clip a Twitch/YouTube VOD:

1. **Create the OpenClip job (`autoExport: false`):**
   ```bash
   curl -s -X POST -H 'Content-Type: application/json' -H 'Origin: http://localhost:5173' \
     -d '{"url":"<VOD_URL>","options":{"model":"tinyasr","language":"en","autoExport":false}}' \
     http://localhost:5173/api/jobs
   ```
   Wait for `work/<id>/job.json` to reach `status: "complete"`.
2. **Filter for active gameplay + speech:**
   - Check `work/<id>/signals.json` (`action`), `work/<id>/transcript.json` (`words`), and extract 3–6 frame strips from `work/<id>/source.mp4`.
   - Exclude Just Chatting / full-screen facecam, browser/lobby-only menus, music-only, and silent segments. Mark discarded clips `kept: false` via `PATCH /api/jobs/<id>/clips/<clipId>`.
3. **Calibrate camera & clean-snapped gameplay:**
   - Fetch a 1080p section (`ensureSection` with an absolute `folder` path) and measure the exact webcam box `cam: [x, y, w, h]`.
   - **Clean snap:** Set `game[0]` past the webcam overlay's right edge (for example, `game: [0.280, 0, 0.4794, 1]` when a top-left webcam ends at `~0.278`) so zero webcam sliver appears in the bottom 66% gameplay panel.
4. **Render 1080p 60fps with Bold Pop Anton seam captions + effects:**
   - Format: `1080×1920`, `60/1` fps fixed (`server/cut.mjs` / `ffmpeg`).
   - Layout: `camOut: [0, 0, 1, 0.34]` (top 34%) + `gameOut: [0, 0.34, 1, 0.66]` (bottom 66%).
   - Captions: `font: "anton"`, `size: 0.08`, `color: "#ffffff"`, `highlight: "#ffe600"`, `style: "outline"`, `upper: true`, `words: 3`, `x: 0.5`, `y: 0.34`.
   - Optional effects: `reactionWindows` (`1.4×` facecam punch-ins from `server/stack.mjs`) + `effectBeats` (`assets/sfx/soft/*.wav` from `server/effects.mjs`).
5. **Verify & deliver:**
   - Probe every MP4 with `ffprobe` (`1080×1920`, `r_frame_rate: 60/1`, `avg_frame_rate: 60/1`, stereo AAC) and `volumedetect` (non-silent).
   - Visually inspect extracted frames with `read_file`.
   - Save numbered, titled MP4s (`01 - <Title>.mp4`, …) into one dedicated folder in `~/Downloads/`.

---

## 4. Quick One-Command CLI Shortcut

```bash
npm run auto-clip -- "https://www.twitch.tv/videos/2973393374" --count 15
```

Runs `scripts/twitch-clip.mjs` (`--count`, `--cam x,y,w,h`, `--port 5173`).
