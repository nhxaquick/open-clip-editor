#!/usr/bin/env node
/**
 * One-command pro gaming clipper workflow:
 * 1. Imports a Twitch/YouTube VOD via the local OpenClip server (TinyASR + signals, autoExport: false)
 * 2. Filters for verified Gameplay + Speech + Reaction moments (no music-only or silent clips)
 * 3. Renders 1080p 60fps 9:16 clips (Camera on top 34% + Center-cropped Gameplay 66% + Bold Pop Anton seam captions)
 * 4. Saves numbered, titled MP4s into ~/Downloads/<stream-folder>/
 *
 * Usage:
 *   node scripts/twitch-clip.mjs <url> [--count 15] [--cam x,y,w,h] [--port 5173]
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const url = args.find((a) => !a.startsWith('--'));
if (!url) {
  console.error('Usage: node scripts/twitch-clip.mjs <twitch-or-youtube-url> [--count 15] [--cam x,y,w,h] [--port 5173]');
  process.exit(1);
}

const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const PORT = Number(flag('--port', process.env.PORT || 5173));
const BASE = `http://127.0.0.1:${PORT}`;
const COUNT = Math.max(1, Math.min(30, Number(flag('--count', 15))));
const CAM_RAW = flag('--cam', '0.01,0.04,0.27,0.31').split(',').map(Number);
const CAM = CAM_RAW.length === 4 && CAM_RAW.every(Number.isFinite) ? CAM_RAW : [0.01, 0.04, 0.27, 0.31];

const LAYOUT = {
  cam: CAM,
  game: [0.22, 0.02, 0.56, 0.96],
  camOut: [0, 0, 1, 0.34],
  gameOut: [0, 0.34, 1, 0.66],
  camOnTop: true,
  camHidden: false,
};

const CAPTIONS = {
  font: 'anton',
  size: 0.078,
  color: '#ffffff',
  highlight: '#ffe600',
  style: 'outline',
  boxColor: '#000000',
  upper: true,
  words: 3,
  x: 0.5,
  y: 0.34,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtTime = (s) => `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
const safeTitle = (s) =>
  String(s || 'Gameplay Highlight')
    .replace(/[\\/:*?"<>|“”]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 42) || 'Gameplay Highlight';

async function api(p, init) {
  const r = await fetch(`${BASE}${p}`, { headers: { 'Content-Type': 'application/json' }, ...init });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

function pickMoments(tr, sig, limit) {
  const rms = (tr.energy || []).map((e) => e.rms);
  const med = [...rms].sort((a, b) => a - b)[Math.floor(rms.length / 2)] || 0.01;
  const act = sig?.action || [];
  const words = tr.words || [];
  const candidates = [];

  for (let t = 90; t < (tr.duration || 0) - 60; t += 10) {
    const a = t - 20;
    const b = t + 20;
    let maxA = 0;
    for (let s = Math.floor(a); s <= Math.ceil(b); s++) maxA = Math.max(maxA, act[s] || 0);
    if (act.length && maxA < 1.8) continue;

    let maxR = 0;
    for (let i = Math.floor(a / 0.5); i < Math.ceil(b / 0.5) && i < rms.length; i++) maxR = Math.max(maxR, rms[i]);
    const ratio = maxR / med;
    if (ratio < 2.8) continue;

    const cw = words.filter((w) => w.start >= a && w.end <= b && !/^\[.*\]$/.test(w.text));
    if (cw.length < 18) continue;

    const sample = cw.slice(0, 6).map((w) => w.text.replace(/[^\p{L}\p{N}' ]/gu, '')).join(' ');
    candidates.push({
      t,
      start: Math.floor(a),
      end: Math.ceil(b),
      title: safeTitle(sample),
      score: ratio + maxA * 2 + Math.min(20, cw.length / 3),
    });
  }

  candidates.sort((x, y) => y.score - x.score);
  const picked = [];
  for (const c of candidates) {
    if (picked.every((p) => Math.abs(p.t - c.t) >= 120)) picked.push(c);
    if (picked.length >= limit) break;
  }
  return picked;
}

async function main() {
  console.log(`Queueing ${url} on ${BASE}...`);
  let job = await api('/api/jobs', {
    method: 'POST',
    body: JSON.stringify({
      url,
      options: { editTemplate: 'context-hit', model: 'tinyasr', language: 'auto', autoExport: false },
    }),
  });

  while (!['complete', 'failed', 'cancelled'].includes(job.status)) {
    await sleep(5000);
    job = await api(`/api/jobs/${job.id}`);
    console.log(`[${job.stage}] ${Math.round((job.progress || 0) * 100)}% - ${job.message}`);
  }
  if (job.status !== 'complete') throw new Error(`Job ${job.status}: ${job.message}`);

  const tr = await api(`/api/jobs/${job.id}/transcript`);
  const workDir = path.resolve('work', job.id);
  const sigPath = path.join(workDir, 'signals.json');
  const sig = fs.existsSync(sigPath) ? JSON.parse(fs.readFileSync(sigPath, 'utf8')) : null;
  const moments = pickMoments(tr, sig, COUNT);
  if (!moments.length) throw new Error('No verified gameplay + speech moments found.');

  const folderSlug = safeTitle(job.creator?.name || job.title || job.id).replace(/\s+/g, '-').toLowerCase();
  const outDir = path.join(process.env.HOME, 'Downloads', `clips-${folderSlug}-${job.id.slice(0, 6)}`);
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`Rendering ${moments.length} clips into ${outDir}...`);

  for (let i = 0; i < moments.length; i++) {
    const m = moments[i];
    const num = String(i + 1).padStart(2, '0');
    const filename = `${num} - ${m.title} (${fmtTime(m.start)}).mp4`;
    const cut = await api(`/api/jobs/${job.id}/cuts`, {
      method: 'POST',
      body: JSON.stringify({
        segments: [{ start: m.start, end: m.end }],
        format: 'shorts',
        quality: 1080,
        framing: 'split',
        layout: LAYOUT,
        captions: CAPTIONS,
        title: `${num} - ${m.title}`,
      }),
    });

    for (;;) {
      await sleep(4000);
      const cur = await api(`/api/jobs/${job.id}`);
      const c = (cur.cuts || []).find((x) => x.id === cut.id);
      if (c?.status === 'done') {
        const res = await fetch(`${BASE}/api/jobs/${job.id}/cuts/${cut.id}?download=1`);
        fs.writeFileSync(path.join(outDir, filename), Buffer.from(await res.arrayBuffer()));
        console.log(`Saved ${filename} (${Math.round(c.bytes / 1e6)} MB)`);
        break;
      }
      if (c?.status === 'failed') {
        console.error(`Failed ${filename}: ${c.error}`);
        break;
      }
    }
  }
  console.log(`Done! All clips saved in: ${outDir}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
