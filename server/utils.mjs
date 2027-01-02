import fs from 'node:fs';

/** Create an Error with an HTTP status code attached. */
export const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/** Parse a positive finite number, falling back to `d`. */
export const posNum = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

/** Join transcript words overlapping [a, b] into trimmed single-spaced text. */
export const textIn = (words, a, b) =>
  words.filter((w) => w.end > a && w.start < b).map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();

/** Read and parse a JSON file, returning `fallback` (or calling it with the error) on failure. */
export function readJson(file, fallback = {}) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return typeof fallback === 'function' ? fallback(error) : fallback;
  }
}
