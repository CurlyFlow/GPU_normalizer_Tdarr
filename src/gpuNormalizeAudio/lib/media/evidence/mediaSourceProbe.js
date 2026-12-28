"use strict";

const { spawnSync } = require("node:child_process");
const { repeatRead } = require("../../ownedProcessLifetime");

const BENIGN_MEDIA_DIAGNOSTICS = [
  /^\[mov,mp4,m4a,3gp,3g2,mj2 @ 0x[0-9a-f]+\] Referenced QT chapter track not found$/,
  /^\[mpeg2video @ 0x[0-9a-f]+\] ignoring pic cod ext after \d+$/,
  /^\[h264 @ 0x[0-9a-f]+\] non-existing SPS \d+ referenced(?: in buffering period)?$/i,
];

function unexpectedMediaDiagnostics(stderr) {
  return String(stderr || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !BENIGN_MEDIA_DIAGNOSTICS.some(pattern => pattern.test(line)))
    .join("\n");
}

function boundedDiagnosticDetail(text) {
  const firstLine = String(text || "").split(/\r?\n/)[0] || "";
  let clean = "";
  for (let i = 0; i < firstLine.length; i += 1) {
    const code = firstLine.charCodeAt(i);
    clean += (code < 0x20 || code === 0x7f) ? " " : firstLine[i];
  }
  const redacted = clean.replace(/(?:^|(?<=[\s"']))\/[^\s"']+/g, "[path]").trim();
  return redacted.length > 200 ? `${redacted.slice(0, 197)}...` : redacted;
}

function inspectMedia(file, executable) {
  const result = repeatRead(() => spawnSync(executable, ["-v", "error", "-analyzeduration", "30000000", "-probesize", "100000000",
    "-show_streams", "-show_format", "-show_chapters", "-of", "json", file],
  { encoding: "utf8", timeout: 60000, maxBuffer: 4 * 1024 * 1024 }));
  const unexpected = unexpectedMediaDiagnostics(result.stderr);
  if (result.error || result.status !== 0 || unexpected) {
    const detail = boundedDiagnosticDetail(unexpected || (result.error ? String(result.error.code || result.error.message || "") : ""));
    throw Error(detail ? `Clock metadata inspection incomplete: ${detail}` : "Clock metadata inspection incomplete");
  }
  const value = JSON.parse(result.stdout);
  if (!Array.isArray(value.streams) || !value.streams.length || value.streams.length > 256) throw Error("Invalid clock metadata");
  return value;
}

function inspectStreams(file, executable) {
  return inspectMedia(file, executable).streams.map(stream => ({ ...stream, type: stream.codec_type }));
}

module.exports = { inspectMedia, inspectStreams, unexpectedMediaDiagnostics };
