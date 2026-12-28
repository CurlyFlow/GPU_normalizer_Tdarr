"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { repeatRead } = require("../../ownedProcessLifetime");
const { unexpectedMediaDiagnostics } = require("./mediaSourceProbe");

const TEXT_SUBTITLE_CODECS = new Set(["mov_text", "subrip", "ass", "ssa", "webvtt"]);
const LEGACY_SUBTITLE_CHARENC = "CP1252";
const INVALID_SUBTITLE_UTF8 = /Invalid UTF-8 in decoded subtitles text/i;
const BENIGN_SUBTITLE_CHARENC_DIAGNOSTIC = /^\[[^\]]+ @ 0x[0-9a-f]+\] Character encoding is only supported with subtitles codecs$/;

function unexpectedSubtitleDiagnostics(stderr) {
  return unexpectedMediaDiagnostics(stderr)
    .split("\n")
    .filter((line) => line && !BENIGN_SUBTITLE_CHARENC_DIAGNOSTIC.test(line))
    .join("\n");
}

function isInvalidSubtitleUtf8(stderr) {
  return INVALID_SUBTITLE_UTF8.test(String(stderr || ""));
}

function boundedSubtitleDiagnostic(stderr) {
  const redacted = String(stderr || "")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/\b[a-f0-9]{32,64}\b/gi, "[redacted-token]")
    .replace(/((?:api[_-]?key|token|password|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  return redacted.length > 300 ? `...${redacted.slice(-297)}` : redacted;
}

function subtitleDecodeError(label, run) {
  const parts = [];
  if (run.error) parts.push(`error ${run.error.code || run.error.message}`);
  if (run.signal) parts.push(`signal ${run.signal}`);
  if (run.status !== null && run.status !== undefined) parts.push(`exit ${run.status}`);
  const diag = boundedSubtitleDiagnostic(run.stderr);
  if (diag) parts.push(diag);
  return new Error(`${label} (${parts.join(": ") || "unknown decoder failure"})`);
}

function runSubtitleSrt(file, selector, ffmpeg, codec, inputPrefix = []) {
  return repeatRead(() => spawnSync(ffmpeg, [
    "-hide_banner", "-v", "error", "-nostdin", "-xerror", "-copyts",
    ...inputPrefix, "-i", file,
    "-map", selector, "-c:s", codec, "-f", "srt", "pipe:1",
  ], { encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024 }));
}

function decodeSubtitleSrt(file, selector, ffmpeg, { codec = "text", label = "Subtitle text could not be decoded" } = {}) {
  const utf8 = runSubtitleSrt(file, selector, ffmpeg, codec);
  // Check Invalid UTF-8 before exit status so even an exit-0 warning triggers CP1252 fallback.
  if (!utf8.error && isInvalidSubtitleUtf8(utf8.stderr)) {
    const legacy = runSubtitleSrt(file, selector, ffmpeg, codec, ["-sub_charenc:s", LEGACY_SUBTITLE_CHARENC]);
    if (!legacy.error && legacy.status === 0 && !unexpectedSubtitleDiagnostics(legacy.stderr)) {
      return { text: legacy.stdout, encoding: LEGACY_SUBTITLE_CHARENC };
    }
    throw subtitleDecodeError(label, legacy);
  }
  if (!utf8.error && utf8.status === 0 && !unexpectedSubtitleDiagnostics(utf8.stderr)) return { text: utf8.stdout, encoding: "utf8" };
  throw subtitleDecodeError(label, utf8);
}

function detectCp1252SubtitleStreams(file, streamIndices, ffmpeg) {
  const unique = [...new Set(streamIndices)].sort((a, b) => a - b);
  if (!unique.length) return [];
  if (unique.length > 1) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opx-sub-utf8-"));
    try {
      const args = ["-hide_banner", "-v", "error", "-nostdin", "-xerror", "-copyts", "-i", file];
      unique.forEach((index, pos) => args.push("-map", `0:${index}`, "-c:s", "text", "-f", "srt", path.join(dir, `s${pos}.srt`)));
      const batch = repeatRead(() => spawnSync(ffmpeg, args, { encoding: "utf8", timeout: 180000, maxBuffer: 8 * 1024 * 1024 }));
      if (batch.error || !isInvalidSubtitleUtf8(batch.stderr)) return [];
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const detected = [];
  for (const index of unique) {
    const utf8 = runSubtitleSrt(file, `0:${index}`, ffmpeg, "text");
    if (!utf8.error && isInvalidSubtitleUtf8(utf8.stderr)) detected.push(index);
  }
  return detected;
}

function isTextSubtitleStream(stream) {
  const type = String(stream?.codec_type || stream?.type || "").toLowerCase();
  const codec = String(stream?.codec_name || "").toLowerCase();
  return type === "subtitle" && TEXT_SUBTITLE_CODECS.has(codec);
}

function canonicalSubtitleSrt(file, selector, tools, cache = null) {
  const key = `${file}\0${selector}`;
  if (cache?.has(key)) return cache.get(key);
  const { text } = decodeSubtitleSrt(file, selector, tools.ffmpeg);
  if (cache) cache.set(key, text);
  return text;
}

function prewarmCanonicalSubtitles(file, selectors, tools, cache = new Map()) {
  const unique = [...new Set(selectors)].filter((selector) => !cache.has(`${file}\0${selector}`));
  if (unique.length <= 1) return cache;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opx-sub-batch-"));
  try {
    const args = ["-hide_banner", "-v", "error", "-nostdin", "-xerror", "-copyts", "-i", file];
    const outputs = unique.map((selector, index) => {
      const out = path.join(dir, `s${index}.srt`);
      args.push("-map", selector, "-c:s", "text", "-f", "srt", out);
      return { selector, out };
    });
    const run = repeatRead(() => spawnSync(tools.ffmpeg, args, { encoding: "utf8", timeout: 180000, maxBuffer: 8 * 1024 * 1024 }));
    if (!run.error && run.status === 0 && !unexpectedSubtitleDiagnostics(run.stderr)) {
      for (const { selector, out } of outputs) {
        if (fs.existsSync(out)) cache.set(`${file}\0${selector}`, fs.readFileSync(out, "utf8"));
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return cache;
}

// FFmpeg `subrip -> text` leaves leading ASCII space after stripped ASS override
// tags (e.g. `{\an8} <i>text</i>` -> ` text`), whereas `subrip -> mov_text -> text`
// trims per-line leading/trailing horizontal whitespace. Normalize only per-line
// edge spaces/tabs so cue text, line breaks, and exact timings remain strict.
function normalizeSubtitleCueText(text) {
  return String(text || "")
    .split("\n")
    .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ""))
    .join("\n");
}

function subtitleCues(text) {
  assert.equal(typeof text, "string", "Subtitle text could not be decoded");
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const headers = [...normalized.matchAll(/^(\d+)\n(\d{2,}):([0-5]\d):([0-5]\d),(\d{3}) --> (\d{2,}):([0-5]\d):([0-5]\d),(\d{3})\n/gm)];
  assert.ok(headers.length > 0 && headers[0].index === 0, "Invalid decoded subtitle cues");
  const millis = (parts, index) => ((BigInt(parts[index]) * 60n + BigInt(parts[index + 1])) * 60n
    + BigInt(parts[index + 2])) * 1000n + BigInt(parts[index + 3]);
  return headers.map((header, index) => {
    assert.equal(BigInt(header[1]), BigInt(index + 1), "Invalid decoded subtitle numbering");
    const body = normalized.slice(header.index + header[0].length, headers[index + 1]?.index ?? normalized.length);
    assert.ok(body.endsWith("\n\n"), "Incomplete decoded subtitle cue");
    const cue = {
      start: millis(header, 2),
      end: millis(header, 6),
      text: normalizeSubtitleCueText(body.slice(0, -2)),
    };
    assert.ok(cue.end >= cue.start, "Invalid decoded subtitle duration");
    return cue;
  });
}

function visibleCues(cues) {
  let previousEnd = null;
  return cues.filter((cue) => {
    if (cue.text !== "") {
      previousEnd = previousEnd === null || cue.end > previousEnd ? cue.end : previousEnd;
      return true;
    }
    // movtextdec drops empty end markers because visible cue durations already
    // encode their endpoint. An empty event must not truncate an active cue.
    assert.ok(previousEnd === null || cue.start >= previousEnd, "Subtitle clear overlaps a visible cue");
    return false;
  });
}

function resolveFragmentedMovTextEnds(file, selector, cues, tools) {
  if (!cues.length || !cues.every((cue) => cue.end === cue.start) || !tools?.ffprobe) return cues;
  const select = String(selector).replace(/^0:/, "");
  const run = repeatRead(() => spawnSync(tools.ffprobe, [
    "-v", "error", "-select_streams", select, "-show_streams", "-show_packets",
    "-show_entries", "stream=codec_name,time_base:packet=pts,duration,size",
    "-of", "compact=p=1:nk=0", file,
  ], { encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024 }));
  if (run.error || run.status !== 0 || run.stderr.trim()) return cues;
  let codec = "", timeBase = "";
  const packets = [];
  for (const line of run.stdout.split(/\r?\n/)) {
    if (line.startsWith("stream|")) {
      const mCodec = line.match(/\|codec_name=([^|]+)/);
      const mTb = line.match(/\|time_base=([^|]+)/);
      if (mCodec) codec = mCodec[1];
      if (mTb) timeBase = mTb[1];
    } else if (line.startsWith("packet|")) {
      const mPts = line.match(/\|pts=(-?\d+)/);
      const mDur = line.match(/\|duration=([^|]+)/);
      const mSize = line.match(/\|size=(\d+)/);
      if (mPts && mSize) {
        packets.push({ pts: BigInt(mPts[1]), durMissing: !mDur || mDur[1] === "N/A", size: Number(mSize[1]) });
      }
    }
  }
  const tbMatch = /^1\/([1-9]\d{0,9})$/.exec(timeBase);
  if (codec !== "mov_text" || !tbMatch || !packets.length || !packets.every((p) => p.durMissing)) {
    return cues;
  }
  const tbDen = BigInt(tbMatch[1]);
  const toMs = (pts) => (pts * 1000n + (pts >= 0n ? tbDen / 2n : -(tbDen / 2n))) / tbDen;
  const resolved = [];
  let cursor = 0;
  for (const cue of cues) {
    while (cursor < packets.length && (packets[cursor].size <= 2 || toMs(packets[cursor].pts) < cue.start)) cursor += 1;
    if (cursor >= packets.length || toMs(packets[cursor].pts) !== cue.start) return cues;
    let nextIdx = cursor + 1;
    while (nextIdx < packets.length && toMs(packets[nextIdx].pts) <= cue.start) nextIdx += 1;
    if (nextIdx >= packets.length) return cues;
    resolved.push({ ...cue, end: toMs(packets[nextIdx].pts) });
    cursor = nextIdx;
  }
  return resolved;
}

function verifyTextSubtitleSemantic(sourceFile, sourceSelector, candidateFile, candidateSelector, offset, tools, message = "Subtitle cues or timestamps changed", cache = null) {
  const before = resolveFragmentedMovTextEnds(sourceFile, sourceSelector, visibleCues(subtitleCues(canonicalSubtitleSrt(sourceFile, sourceSelector, tools, cache))), tools);
  const after = resolveFragmentedMovTextEnds(candidateFile, candidateSelector, visibleCues(subtitleCues(canonicalSubtitleSrt(candidateFile, candidateSelector, tools, cache))), tools);
  const numerator = BigInt(offset.numerator) * 1000n;
  const denominator = BigInt(offset.denominator);
  assert.ok(denominator > 0n && numerator % denominator === 0n, "Subtitle offset is not exact milliseconds");
  const shift = numerator / denominator;
  assert.deepEqual(after, before.map((cue) => ({ ...cue, start: cue.start + shift, end: cue.end + shift })), message);
  return { cues: after.length };
}

module.exports = {
  TEXT_SUBTITLE_CODECS,
  LEGACY_SUBTITLE_CHARENC,
  isInvalidSubtitleUtf8,
  decodeSubtitleSrt,
  detectCp1252SubtitleStreams,
  isTextSubtitleStream,
  canonicalSubtitleSrt,
  prewarmCanonicalSubtitles,
  normalizeSubtitleCueText,
  resolveFragmentedMovTextEnds,
  subtitleCues,
  visibleCues,
  verifyTextSubtitleSemantic,
};
