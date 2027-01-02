/**
 * TinyASR (TelegramMessenger/TinyASR) WASM transcription worker.
 * Drop-in replacement for workers/transcribe.py: emits JSON-lines progress and writes transcript.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache', 'tinyasr');
const HF_MODELS = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models';
const GH_WASM = 'https://raw.githubusercontent.com/dkaraush/tinyasr/main/web/tinyasr.wasm';

const MODEL_PACKS = [
  { file: 'en-ru-uk.tzf', langs: ['en', 'ru', 'uk'] },
  { file: 'en-km.tzf', langs: ['km'] },
  { file: 'en-es-it-pt.tzf', langs: ['es', 'it', 'pt'] },
  { file: 'fr-de.tzf', langs: ['fr', 'de'] },
  { file: 'id-ms.tzf', langs: ['id', 'ms'] },
  { file: 'th-lo.tzf', langs: ['th', 'lo'] },
  { file: 'vi.tzf', langs: ['vi'] },
  { file: 'ja.tzf', langs: ['ja'] },
  { file: 'ko.tzf', langs: ['ko'] },
  { file: 'zh.tzf', langs: ['zh'] },
  { file: 'ar.tzf', langs: ['ar'] },
  { file: 'hi-mr-ur.tzf', langs: ['hi', 'mr', 'ur'] },
  { file: 'tr-az.tzf', langs: ['tr', 'az'] },
  { file: 'pl-cs-sk.tzf', langs: ['pl', 'cs', 'sk'] },
];

const event = (kw) => console.log(JSON.stringify(kw));

function pickPack(lang) {
  const code = !lang || lang === 'auto' ? 'en' : lang.toLowerCase();
  const pack = MODEL_PACKS.find((p) => p.langs.includes(code)) || MODEL_PACKS[0];
  const resolvedLang = pack.langs.includes(code) ? code : pack.langs[0];
  return { file: pack.file, lang: resolvedLang };
}

async function ensureFile(name, url, gunzip = false) {
  fs.mkdirSync(CACHE, { recursive: true });
  const target = path.join(CACHE, name);
  if (fs.existsSync(target) && fs.statSync(target).size > 0) return fs.readFileSync(target);
  event({ stage: 'transcribe', progress: 0, message: `Downloading TinyASR ${name}` });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${name}: HTTP ${res.status}`);
  const raw = Buffer.from(await res.arrayBuffer());
  const data = gunzip ? zlib.gunzipSync(raw) : raw;
  const part = `${target}.partial`;
  fs.writeFileSync(part, data);
  fs.renameSync(part, target);
  return data;
}

function readWavPcm16(filename) {
  const buf = fs.readFileSync(filename);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a WAV file');
  }
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      const dataStart = offset + 8;
      const sampleCount = Math.floor(Math.min(size, buf.length - dataStart) / 2);
      const pcm = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        pcm[i] = buf.readInt16LE(dataStart + i * 2) / 32768;
      }
      return pcm;
    }
    offset += 8 + size + (size & 1);
  }
  throw new Error('WAV file has no data chunk');
}

function energyBins(pcm, hop = 8000) {
  const out = [];
  for (let i = 0; i < pcm.length; i += hop) {
    const end = Math.min(pcm.length, i + hop);
    let sum = 0;
    for (let k = i; k < end; k++) sum += pcm[k] * pcm[k];
    out.push({ time: +(i / 16000).toFixed(3), rms: +Math.sqrt(sum / Math.max(1, end - i)).toFixed(5) });
  }
  return out;
}

function buildSegments(words) {
  const segments = [];
  let cur = [];
  for (const w of words) {
    if (cur.length && (w.start - cur.at(-1).end > 1.0 || /[.!?]$/.test(cur.at(-1).text))) {
      segments.push({ start: cur[0].start, end: cur.at(-1).end, text: cur.map((x) => x.text).join(' ') });
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length) segments.push({ start: cur[0].start, end: cur.at(-1).end, text: cur.map((x) => x.text).join(' ') });
  return segments;
}

function mergeRegions(regions, duration) {
  const out = [];
  for (const r of regions
    .map((x) => ({ start: Math.max(0, Number(x.start)), end: Math.min(duration, Number(x.end)) }))
    .filter((x) => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end - x.start >= 0.5)
    .sort((a, b) => a.start - b.start)) {
    if (out.length && r.start <= out.at(-1).end) out.at(-1).end = Math.max(out.at(-1).end, r.end);
    else out.push(r);
  }
  return out;
}

const REGION_GAP = 1.0;
function joinRegions(pcm, regions, rate = 16000) {
  const gap = Math.round(REGION_GAP * rate);
  const total = regions.reduce((n, r) => n + Math.max(0, Math.round(r.end * rate) - Math.round(r.start * rate)) + gap, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const r of regions) {
    const a = Math.round(r.start * rate);
    const b = Math.round(r.end * rate);
    out.set(pcm.subarray(a, b), at);
    at += b - a + gap;
  }
  return out;
}

function toStreamTime(words, regions) {
  const starts = [];
  let at = 0;
  for (const r of regions) {
    starts.push(at);
    at += r.end - r.start + REGION_GAP;
  }
  const back = (t, k = null) => {
    if (k === null) {
      k = 0;
      for (let i = 0; i < starts.length; i++) if (starts[i] <= t) k = i; else break;
    }
    const r = regions[k];
    return [Math.min(r.end, r.start + Math.max(0, t - starts[k])), k];
  };
  const mapped = [];
  for (const w of words) {
    const [a, k] = back(w.start);
    const [b] = back(w.end, k);
    if (b > a) mapped.push({ ...w, start: +a.toFixed(4), end: +b.toFixed(4) });
  }
  return mapped;
}

async function main() {
  const args = process.argv.slice(2);
  const audioPath = args[0];
  const outputPath = args[1];
  if (!audioPath || !outputPath) throw new Error('Usage: tinyasr.mjs <audio.wav> <output.json> [--language ...]');

  let language = 'auto';
  let minWords = 8;
  let regionsPath = null;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--language' && args[i + 1]) language = args[++i];
    else if (args[i] === '--min-words' && args[i + 1]) minWords = Math.max(0, Number(args[++i]) || 0);
    else if (args[i] === '--regions' && args[i + 1]) regionsPath = args[++i];
  }

  event({ stage: 'transcribe', progress: 0, message: 'Loading TinyASR engine and audio' });
  const { file: modelFile, lang } = pickPack(language);
  const [wasmBytes, vadBytes, modelBytes] = await Promise.all([
    ensureFile('tinyasr.wasm', GH_WASM, false),
    ensureFile('silero_vad.onnx', `${HF_MODELS}/silero_vad.onnx.gz`, true),
    ensureFile(modelFile, `${HF_MODELS}/${modelFile}.gz`, true),
  ]);

  const { instance } = await WebAssembly.instantiate(wasmBytes, {
    env: { now: () => performance.now() / 1000 },
  });
  const x = instance.exports;
  const mem = () => new Uint8Array(x.memory.buffer);
  const str = (ptr) => {
    if (!ptr) return '';
    const m = mem();
    let end = ptr;
    while (m[end]) end++;
    return new TextDecoder().decode(m.subarray(ptr, end));
  };
  const put = (bytes) => {
    const p = x.tinyasr_alloc(bytes.length);
    mem().set(bytes, p);
    return [p, bytes.length];
  };
  const cstr = (s) => put(new TextEncoder().encode(`${s}\0`));
  const free = ([p, n]) => x.tinyasr_dealloc(p, n);

  const aPtr = put(modelBytes);
  const vPtr = put(vadBytes);
  const errPtr = x.tinyasr_alloc(512);
  const m = x.tinyasr_load(aPtr[0], aPtr[1], vPtr[0], vPtr[1], errPtr, 512);
  free(aPtr);
  free(vPtr);
  const loadErr = str(errPtr);
  x.tinyasr_dealloc(errPtr, 512);
  if (!m) throw new Error(loadErr || `Failed to load TinyASR model ${modelFile}`);

  const fullPcm = readWavPcm16(audioPath);
  const fullDuration = fullPcm.length / 16000;
  let pcm = fullPcm;
  let regions = null;
  if (regionsPath) {
    regions = mergeRegions(JSON.parse(fs.readFileSync(regionsPath, 'utf8')), fullDuration);
    if (!regions.length) throw new Error('No stretches of the stream to transcribe');
    pcm = joinRegions(fullPcm, regions);
  }
  const duration = pcm.length / 16000;

  const lPtr = cstr(lang);
  const sErr = x.tinyasr_alloc(512);
  mem()[sErr] = 0;
  const session = x.tinyasr_file_new(m, lPtr[0], 1, sErr, 512);
  free(lPtr);
  const sesErr = str(sErr);
  x.tinyasr_dealloc(sErr, 512);
  if (!session) throw new Error(sesErr || `Failed to start TinyASR session for ${lang}`);

  const words = [];
  const drain = () => {
    for (;;) {
      const rPtr = x.tinyasr_file_next(session);
      if (!rPtr) break;
      const items = JSON.parse(str(rPtr));
      for (const w of items) {
        const text = String(w.text || '').trim();
        const start = Number(w.start);
        const end = Number(w.end);
        if (text && Number.isFinite(start) && Number.isFinite(end) && end > start) {
          words.push({ start: +start.toFixed(4), end: +end.toFixed(4), text, probability: 1 });
        }
      }
    }
  };

  const CHUNK = 80000; // 5 s at 16 kHz
  for (let off = 0; off < pcm.length; off += CHUNK) {
    const ch = pcm.subarray(off, Math.min(off + CHUNK, pcm.length));
    const p = x.tinyasr_alloc(ch.length * 4);
    new Float32Array(x.memory.buffer, p, ch.length).set(ch);
    try {
      x.tinyasr_file_push(session, p, ch.length);
    } finally {
      x.tinyasr_dealloc(p, ch.length * 4);
    }
    drain();
    const pos = Math.min(duration, Math.max(0, x.tinyasr_file_position(session)));
    event({
      stage: 'transcribe',
      progress: Math.min(0.99, (off + ch.length) / Math.max(1, pcm.length)),
      message: `TinyASR (${lang}) ${pos.toFixed(0)} / ${duration.toFixed(0)}s · ${words.length} words`,
      processedSeconds: +pos.toFixed(4),
      totalSeconds: duration,
      wordCount: words.length,
    });
  }
  x.tinyasr_file_finish(session);
  drain();
  const detectedLang = str(x.tinyasr_file_lang(session)) || lang;
  x.tinyasr_file_free(session);

  const rawWords = regions ? toStreamTime(words, regions) : words;
  const finalWords = detectedLang === 'km' || lang === 'km' ? mergeKhmerWords(rawWords) : rawWords;
  if (finalWords.length < minWords) {
    throw new Error('Not enough spoken words found. Try a speech-based video or a different language.');
  }

  const out = {
    language: detectedLang,
    duration: fullDuration,
    words: finalWords,
    segments: buildSegments(finalWords),
    model: 'tinyasr',
    ...(regions ? { coverage: regions.map((r) => [r.start, r.end]) } : {}),
    energy: energyBins(fullPcm),
  };

  const part = `${outputPath}.partial`;
  fs.writeFileSync(part, JSON.stringify(out), 'utf8');
  fs.renameSync(part, outputPath);
  event({
    stage: 'transcribe',
    progress: 1,
    message: `${finalWords.length} words ready (TinyASR)`,
    processedSeconds: fullDuration,
    totalSeconds: fullDuration,
    wordCount: finalWords.length,
  });
}

/** Merge TinyASR Khmer syllable tokens into proper Khmer words using Intl.Segmenter('km'), keeping word timestamps. */
export function mergeKhmerWords(words) {
  if (!Array.isArray(words) || !words.length || typeof Intl.Segmenter !== 'function') return words;
  const isKm = (s) => /[\u1780-\u17FF]/.test(String(s || ''));
  const seg = new Intl.Segmenter('km', { granularity: 'word' });
  const out = [];
  let i = 0;
  while (i < words.length) {
    if (!isKm(words[i].text)) { out.push(words[i++]); continue; }
    const run = [words[i++]];
    while (i < words.length && isKm(words[i].text) && words[i].start - run.at(-1).end < 0.35) run.push(words[i++]);
    let joined = '';
    const spans = run.map((w) => {
      const a = joined.length;
      joined += w.text;
      return { a, b: joined.length, start: w.start, end: w.end };
    });
    for (const s of seg.segment(joined)) {
      const text = s.segment.trim();
      if (!text) continue;
      const sa = s.index, sb = sa + s.segment.length;
      const hit = spans.filter((t) => t.b > sa && t.a < sb);
      const start = hit[0]?.start ?? run[0].start;
      const end = Math.max(start + 0.02, hit.at(-1)?.end ?? run.at(-1).end);
      out.push({ start: +start.toFixed(4), end: +end.toFixed(4), text, probability: 1 });
    }
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    event({ error: String(err?.message || err) });
    process.exit(1);
  });
}
