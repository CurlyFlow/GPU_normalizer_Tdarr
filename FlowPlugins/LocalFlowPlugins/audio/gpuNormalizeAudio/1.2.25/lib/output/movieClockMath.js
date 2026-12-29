"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");

const MOVIE_CONTAINERS = new Set(["mp4", "m4v", "mov", "m4a", "ipod"]);
const MAX_MOVIE_SCALE = 2147483647n;

function clockGcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

function isMovieContainer(container) {
  return MOVIE_CONTAINERS.has(String(container || "").trim().toLowerCase());
}

function secondsToMicros(value) {
  const match = String(value ?? "0").match(/^(-?)(\d+)(?:\.(\d{1,6}))?$/);
  if (!match) return null;
  const micros = BigInt(match[2]) * 1000000n + BigInt((match[3] || "").padEnd(6, "0") || "0");
  return match[1] ? -micros : micros;
}

function microsToSeconds(micros) {
  const size = micros < 0n ? -micros : micros;
  return `${micros < 0n ? "-" : ""}${size / 1000000n}.${String(size % 1000000n).padStart(6, "0")}`;
}

function exactMovieTimescale(denominators) {
  assert.ok(Array.isArray(denominators) && denominators.length > 0 && denominators.length <= 1024);
  let scale = 1n;
  for (const value of denominators) {
    assert.match(String(value), /^[1-9]\d{0,79}$/, "Invalid movie clock denominator");
    const denominator = BigInt(value);
    assert.ok(denominator <= MAX_MOVIE_SCALE, "Movie clock denominator exceeds native bounds");
    scale = scale / clockGcd(scale, denominator) * denominator;
    assert.ok(scale <= MAX_MOVIE_SCALE, "Exact movie clock exceeds native bounds");
  }
  return Number(scale);
}

// Matching Jellyfin AAC's ff_mpeg4audio_sample_rates: no codec-rate guess.
const AAC_MOVIE_TIMESCALE = exactMovieTimescale([
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
]);

function privateAacMovieArgs(outputPath, outputFormat = "") {
  const container = outputFormat || path.extname(outputPath).slice(1).toLowerCase();
  return isMovieContainer(container) ? ["-movie_timescale", String(AAC_MOVIE_TIMESCALE)] : [];
}

function movieClockDenominator(time) {
  assert.match(String(time?.numerator), /^-?\d{1,80}$/);
  assert.match(String(time?.denominator), /^[1-9]\d{0,79}$/);
  const n = BigInt(time.numerator), d = BigInt(time.denominator);
  return d / clockGcd(n < 0n ? -n : n, d);
}

function exactPositiveStartShift(inputStreams, formatStartTime) {
  let neededNum = 0n;
  let neededDen = 1n;
  const updateMax = (num, den) => {
    if (num <= 0n || den <= 0n) return;
    if (num * neededDen > neededNum * den) {
      neededNum = num;
      neededDen = den;
    }
  };
  const fmtMicros = secondsToMicros(formatStartTime);
  if (fmtMicros !== null && fmtMicros < 0n) {
    // +1 us covers sub-microsecond rounding in format.start_time (e.g. -256/48000 = -5333.33... us).
    updateMax(-fmtMicros + 1n, 1000000n);
  }
  let g = 1000n;
  for (const stream of Array.isArray(inputStreams) ? inputStreams : []) {
    const type = stream?.codec_type || stream?.type;
    const tbMatch = String(stream?.time_base || "").match(/^1\/([1-9]\d{0,9})$/);
    if (tbMatch && /^-?\d+$/.test(String(stream?.start_pts ?? ""))) {
      const startPts = BigInt(stream.start_pts);
      if (startPts < 0n) updateMax(-startPts, BigInt(tbMatch[1]));
    }
    if (type === "video" && tbMatch) {
      g = clockGcd(g, BigInt(tbMatch[1]));
    } else if (type === "audio") {
      const rate = Number(stream?.sample_rate);
      if (Number.isSafeInteger(rate) && rate > 0) g = clockGcd(g, BigInt(rate));
    }
  }
  if (neededNum <= 0n) return null;
  const k = (neededNum * g + neededDen - 1n) / neededDen;
  if (k > 10n * g) return null;
  return microsToSeconds(k * (1000000n / g));
}

module.exports = {
  AAC_MOVIE_TIMESCALE,
  MOVIE_CONTAINERS,
  exactMovieTimescale,
  exactPositiveStartShift,
  isMovieContainer,
  microsToSeconds,
  movieClockDenominator,
  privateAacMovieArgs,
  secondsToMicros,
};
