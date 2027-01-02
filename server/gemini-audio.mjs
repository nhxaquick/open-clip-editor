// Gemini multimodal audio transcription for Video Cutter segments (especially accurate for Khmer and mixed speech).
import fs from 'node:fs';
import path from 'node:path';
import { run } from './process.mjs';
import { CACHE } from './config.mjs';
import { writeJsonAtomic } from './atomic.mjs';
import { geminiKeys } from './env.mjs';

const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta/models';

/** Slice `segment` ({start, end}) to a compact mono MP3 in .cache/tmp and return its base64 bytes. */
async function sliceAudioBase64(sourceAudio, { start, end }, signal) {
  const dir = path.join(CACHE, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `gem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mp3`);
  try {
    await run(
      'ffmpeg',
      ['-v', 'error', '-y', '-ss', start.toFixed(3), '-t', Math.max(0.2, end - start).toFixed(3), '-i', sourceAudio, '-ac', '1', '-ar', '16000', '-b:a', '64k', tmp],
      { signal, timeout: 60_000 },
    );
    return fs.readFileSync(tmp).toString('base64');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Transcribe one segment [start, end] with Gemini audio understanding (rotates across multiple keys on quota/429). */
async function transcribeSegment(sourceAudio, seg, language, { keys, model, signal }) {
  const data = await sliceAudioBase64(sourceAudio, seg, signal);
  const dur = +(seg.end - seg.start).toFixed(3);
  const langHint = language === 'km' ? 'Khmer (ភាសាខ្មែរ). Use proper complete Khmer words and natural spelling, never split syllables.' : language && language !== 'auto' ? `language "${language}"` : 'the spoken language';
  const prompt = [
    `Transcribe the spoken speech in this ${dur}s audio clip in ${langHint}.`,
    'Return ONLY a JSON object: {"segments":[{"start":number,"end":number,"text":string}]}.',
    `Timestamps must be in seconds from 0 to ${dur}, tightly matching each spoken phrase (2 to 6 words per segment).`,
    'If there is no speech, return {"segments":[]}.',
  ].join(' ');

  let body = null;
  let lastErr = null;
  for (const key of keys) {
    const res = await fetch(`${GEMINI_API}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: 'audio/mp3', data } }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
      }),
    });
    body = await res.json().catch(() => ({}));
    if (res.ok) { lastErr = null; break; }
    lastErr = new Error(body?.error?.message || `Gemini request failed (${res.status})`);
    if (![429, 500, 502, 503, 504].includes(res.status)) throw lastErr;
  }
  if (lastErr) throw lastErr;
  const raw = body?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('Gemini returned invalid JSON'); }

  const words = [];
  const segmenter = language === 'km' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('km', { granularity: 'word' }) : null;
  for (const item of parsed.segments || []) {
    const a = Math.max(0, Math.min(dur, Number(item.start)));
    const b = Math.max(a + 0.05, Math.min(dur, Number(item.end)));
    const text = String(item.text || '').trim();
    if (!text || !Number.isFinite(a) || !Number.isFinite(b)) continue;
    const tokens = segmenter
      ? [...segmenter.segment(text)].map((s) => s.segment.trim()).filter(Boolean)
      : text.split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const step = (b - a) / tokens.length;
    tokens.forEach((tok, idx) => {
      words.push({
        start: +(seg.start + a + idx * step).toFixed(3),
        end: +Math.min(seg.end, seg.start + a + (idx + 1) * step).toFixed(3),
        text: tok,
      });
    });
  }
  return words;
}

/** Transcribe `segments` via Gemini, update `transcript.json` inside those ranges, and return words per segment. */
export async function geminiCutWords(job, folder, segments, { signal } = {}) {
  const keys = geminiKeys();
  if (!keys.length) throw Object.assign(new Error('Add GEMINI_API_KEY to .env to use Gemini AI transcription'), { status: 409 });
  const sourceAudio = fs.existsSync(path.join(folder, 'audio.wav')) ? path.join(folder, 'audio.wav') : job.sourcePath;
  if (!sourceAudio || !fs.existsSync(sourceAudio)) throw Object.assign(new Error('Audio source not found'), { status: 404 });

  const model = process.env.GEMINI_AUDIO_MODEL || 'gemini-3.5-flash-lite';
  const language = job.options?.language || 'auto';
  const parts = [];
  for (const seg of segments) {
    parts.push(await transcribeSegment(sourceAudio, seg, language, { keys, model, signal }));
  }

  // Merge updated words into transcript.json for the transcribed ranges so exports use them automatically.
  const txFile = path.join(folder, 'transcript.json');
  let tx = { language: language === 'auto' ? 'km' : language, duration: job.metadata?.duration || 0, words: [], segments: [] };
  try { tx = JSON.parse(fs.readFileSync(txFile, 'utf8')); } catch {}
  const inside = (w) => segments.some((s) => w.end > s.start - 0.05 && w.start < s.end + 0.05);
  const merged = [...(tx.words || []).filter((w) => !inside(w)), ...parts.flat()].sort((a, b) => a.start - b.start);
  const coverage = [...(tx.coverage || []), ...segments.map((s) => [s.start, s.end])];
  writeJsonAtomic(txFile, { ...tx, raw: false, coverage, words: merged });
  return parts;
}
