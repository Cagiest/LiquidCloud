#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_CACHE_ROOT = "C:\\presl\\Lyrics\\Spotify Portable\\Data\\Local\\Spotify\\Browser\\Service Worker\\CacheStorage";
const DEFAULT_OUT = "C:\\presl\\SpicyTTMLS";

function usage() {
  console.log("Usage: node spicy-ttml-cli.js <spotify-track-id> [--name <song name>] [--out <folder>] [--cache-root <folder>]");
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function xml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
}

function stamp(n) { return `${Number(n || 0).toFixed(3)}s`; }

function safeName(s) {
  return String(s || "spotify-track").replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").replace(/[ .]+$/, "").slice(0, 160) || "spotify-track";
}

function extractJson(text) {
  const start = text.indexOf('{"ExpiresAt"');
  if (start < 0) return null;
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

function walk(dir) {
  let out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walk(p));
    else out.push(p);
  }
  return out;
}

function findStore(root) {
  for (const index of walk(root).filter(p => path.basename(p) === "index.txt")) {
    let text;
    try { text = fs.readFileSync(index, "utf8"); } catch { continue; }
    if (text.includes("SpicyLyrics_LyricsStore_g1")) {
      const marker = text.indexOf("SpicyLyrics_LyricsStore_g1");
      const guidMatch = text.slice(marker).match(/[0-9a-f]{8}-[0-9a-f-]{27,}/i);
      if (guidMatch) return path.join(path.dirname(index), guidMatch[0]);
    }
  }
  return null;
}

function syllableTtml(id, content, name) {
  const lines = [];
  if (content?.Type === "Syllable" && Array.isArray(content.Content)) {
    for (const line of content.Content) {
      const syllables = (line?.Lead?.Syllables || []).slice();
      if (!syllables.length) continue;
      const begin = Math.min(...syllables.map(s => Number(s.StartTime || 0)));
      const end = Math.max(...syllables.map(s => Number(s.EndTime || s.StartTime || 0)));
      const spans = syllables.map(s => `<span begin="${stamp(s.StartTime)}" end="${stamp(s.EndTime || s.StartTime)}">${xml(s.Text)}</span>`).join("");
      lines.push(`<p begin="${stamp(begin)}" end="${stamp(end)}">${spans}</p>`);
    }
  } else if (Array.isArray(content?.Lines)) {
    for (const line of content.Lines) if (line.Text || line.text) lines.push(`<p>${xml(line.Text || line.text)}</p>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xml:lang="en">\n  <head><metadata><title>${xml(name || id)}</title></metadata></head>\n  <body><div>\n    ${lines.join("\n    ")}\n  </div></body>\n</tt>\n`;
}

const id = process.argv[2];
if (!id || id.startsWith("-")) { usage(); process.exit(2); }
const root = arg("--cache-root", DEFAULT_CACHE_ROOT);
const outDir = arg("--out", DEFAULT_OUT);
const name = arg("--name", `spotify-${id}`);
const store = findStore(root);
if (!store) { console.error(`SpicyLyrics_LyricsStore_g1 was not found below: ${root}`); process.exit(1); }

let found = null;
for (const file of walk(store)) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { continue; }
  const text = buf.toString("utf8");
  if (!text.includes(`/${id}`) && !text.includes(`/${id}\u0000`)) continue;
  const envelope = extractJson(text);
  if (envelope?.Content) { found = envelope; break; }
}
if (!found) { console.error(`No cached timed lyrics found for track ID: ${id}`); process.exit(1); }

fs.mkdirSync(outDir, { recursive: true });
const file = path.join(outDir, `${safeName(name)}.ttml`);
fs.writeFileSync(file, syllableTtml(id, found.Content, name), "utf8");
console.log(file);
