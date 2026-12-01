"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

function canonicalSubtitleSrt(file, selector, tools) {
  const run = spawnSync(tools.ffmpeg, ["-hide_banner", "-v", "error", "-nostdin", "-xerror", "-copyts", "-i", file,
    "-map", selector, "-c:s", "text", "-f", "srt", "pipe:1"],
  { encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  if (run.error || run.status !== 0 || run.stderr.trim()) return null;
  return run.stdout;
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
    const cue = { start: millis(header, 2), end: millis(header, 6), text: body.slice(0, -2) };
    assert.ok(cue.end >= cue.start, "Invalid decoded subtitle duration");
    return cue;
  });
}

function visibleCues(cues) {
  let previousEnd = null;
  return cues.filter(cue => {
    if (cue.text !== "") {
      previousEnd = previousEnd === null || cue.end > previousEnd ? cue.end : previousEnd;
      return true;
    }
    // movtextdec drops empty end markers because visible cue durations already
    // encode their endpoint. An empty event must not truncate an active cue.
    assert.ok(previousEnd === null || cue.start >= previousEnd, "Promoted subtitle clear overlaps a visible cue");
    return false;
  });
}

function verifyPromotedSubtitle(sourceFile, candidateFile, source, candidate, offset, tools) {
  const before = visibleCues(subtitleCues(canonicalSubtitleSrt(sourceFile, `0:${source.index}`, tools)));
  const after = visibleCues(subtitleCues(canonicalSubtitleSrt(candidateFile, `0:${candidate.index}`, tools)));
  const numerator = BigInt(offset.numerator) * 1000n, denominator = BigInt(offset.denominator);
  assert.ok(denominator > 0n && numerator % denominator === 0n, "Promoted subtitle offset is not exact milliseconds");
  const shift = numerator / denominator;
  assert.deepEqual(after, before.map(cue => ({ ...cue, start: cue.start + shift, end: cue.end + shift })),
    "Promoted subtitle cues or timestamps changed");
}

module.exports = { canonicalSubtitleSrt, subtitleCues, verifyPromotedSubtitle };
