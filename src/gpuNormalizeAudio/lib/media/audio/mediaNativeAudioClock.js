"use strict";

const { observeSync, observeAsync, seedObservation } = require("../evidence/mediaEvidenceObservation");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { readEvidenceLines } = require("../evidence/mediaEvidenceFiles");
const { createAudioTimelineAccumulator } = require("../clock/mediaClockEvidence");
const { unexpectedMediaDiagnostics } = require("../evidence/mediaSourceProbe");
const { ownProcessLifetime, limitRunningTime, repeatMissed, repeatRead } = require("../../ownedProcessLifetime");

const STREAM_FIELDS = ["index", "codec_type", "sample_rate", "channels", "time_base"];
const FRAME_FIELDS = ["media_type", "stream_index", "pts", "nb_samples", "channels"];

function clockLine(line) {
  // Compact FFprobe prints empty markers for explicitly unselected side-data
  // sections (FFmpeg 5: "|side_data|", FFmpeg 7: trailing "|"). Nonempty fields reject.
  if (!line || line === "side_data|") return null;
  return line.replace(/(?:\|side_data)*\|$/, "");
}

function compactRow(line, section, fields) {
  const [kind, ...parts] = line.split("|");
  assert.equal(kind, section, "Unexpected native audio evidence section");
  const result = {};
  for (const part of parts) {
    const pair = part.match(/^([^=]+)=([^=]+)$/);
    assert.ok(pair && fields.includes(pair[1]) && !Object.hasOwn(result, pair[1]), "Invalid native audio evidence field");
    result[pair[1]] = pair[2];
  }
  assert.deepEqual(Object.keys(result).sort(), [...fields].sort(), "Incomplete native audio evidence");
  return result;
}

function nativeInteger(value, positive = false) {
  assert.match(value, positive ? /^[1-9]\d{0,18}$/ : /^-?\d{1,19}$/);
  const number = BigInt(value);
  assert.ok(number > -(1n << 63n) && number < (1n << 63n), "Native audio integer is outside int64");
  return number;
}

function validateStreamIdentity(metadata, expected) {
  assert.equal(metadata.codec_type, "audio", "Invalid native audio time base or type");
  for (const [key, observed] of [["sample_rate", expected.sample_rate], ["index", expected.index]]) {
    assert.equal(nativeInteger(metadata[key], key !== "index"), BigInt(observed), "Native audio stream identity changed");
  }
}

function createAudioTimelineParser(expected, overrideTick = null, knownMetadata = null) {
  const source = knownMetadata || expected;
  const base = String(source?.time_base || "").match(/^([1-9]\d{0,18})\/([1-9]\d{0,18})$/);
  if (!knownMetadata) {
    if (!base) return null;
  } else {
    assert.ok(base && knownMetadata.codec_type === "audio", "Invalid native audio time base or type");
    validateStreamIdentity(knownMetadata, expected);
  }
  const baseNum = nativeInteger(base[1], true);
  const baseDen = nativeInteger(base[2], true);
  const rate = Number(source.sample_rate);
  assert.ok(Number.isSafeInteger(rate) && rate > 0, "Invalid native audio rate");
  const expectedIndex = knownMetadata ? knownMetadata.index : String(expected.index);
  const expectedChannels = BigInt(expected.channels);
  const knownTerminalChannels = knownMetadata ? nativeInteger(knownMetadata.channels, true) : null;
  const tick = overrideTick || { numerator: baseNum, denominator: baseDen };
  const accumulator = createAudioTimelineAccumulator(rate, tick);
  let streams = 0;
  let metadata = knownMetadata;
  let firstFrameChannels = null;
  let lastFrameChannels = null;
  let nonExpectedFrames = 0;
  let lastFrameWasNonExpected = false;
  let sampleCount = 0n;
  const channelTransitions = [];
  return {
    pushLine(raw) {
      const line = clockLine(raw);
      if (line === null) return;
      if (line.startsWith("stream|")) {
        assert.equal(++streams, 1, "Duplicate native audio stream evidence");
        const row = compactRow(line, "stream", STREAM_FIELDS);
        if (knownMetadata) {
          assert.deepEqual(row, knownMetadata);
        } else {
          assert.equal(row.time_base, expected.time_base, "Native audio time base changed");
          validateStreamIdentity(row, expected);
          metadata = row;
        }
        return;
      }
      assert.equal(streams, 0, "Native frames followed terminal stream metadata");
      const frame = compactRow(line, "frame", FRAME_FIELDS);
      assert.equal(frame.media_type, "audio");
      assert.equal(frame.stream_index, expectedIndex, "Unexpected decoded audio stream");
      const frameChannels = nativeInteger(frame.channels, true);
      if (firstFrameChannels === null) {
        firstFrameChannels = frameChannels;
        assert.equal(firstFrameChannels, expectedChannels, "Native audio stream identity changed");
        channelTransitions.push({ samples: 0n, channels: frameChannels });
      } else if (frameChannels !== lastFrameChannels) {
        assert.ok(channelTransitions.length < 1000, "Too many audio channel transitions");
        channelTransitions.push({ samples: sampleCount, channels: frameChannels });
      }
      const isNonExpected = frameChannels !== expectedChannels;
      if (isNonExpected) nonExpectedFrames += 1;
      lastFrameWasNonExpected = isNonExpected;
      lastFrameChannels = frameChannels;
      const samples = nativeInteger(frame.nb_samples, true);
      assert.ok(samples <= 2147483647n, "Invalid AVFrame sample count");
      sampleCount += samples;
      const start = frame.pts === "N/A" ? null : { numerator: nativeInteger(frame.pts) * baseNum, denominator: baseDen };
      accumulator.push({ start, frameSamples: samples });
    },
    finish() {
      assert.equal(streams, 1, "Missing native audio stream metadata");
      const terminalChannels = knownTerminalChannels ?? nativeInteger(metadata.channels, true);
      if (terminalChannels === expectedChannels) {
        // Allow only an exact stream or a single trailing EOF frame change (e.g. Blu-ray DTS XXCh).
        assert.ok(nonExpectedFrames === 0 || (nonExpectedFrames === 1 && lastFrameWasNonExpected),
          "Decoded audio channel count changed");
      } else {
        assert.equal(lastFrameChannels, terminalChannels, "Native audio stream identity changed");
      }
      const timeline = accumulator.finish();
      if (channelTransitions.length > 1) timeline.channelTransitions = channelTransitions;
      return timeline;
    },
  };
}

function nativeAudioTimeline(metadata, lines, expected, overrideTick = null) {
  const parser = createAudioTimelineParser(expected, overrideTick, metadata);
  for (const raw of lines) parser.pushLine(raw);
  return parser.finish();
}

function audioTimelineCacheKey(file, index, overrideTick = null) {
  return `${file}\0${index}\0${overrideTick ? `${overrideTick.numerator}/${overrideTick.denominator}` : ""}`;
}

function audioProbeArgs(file, index) {
  const select = index === null ? "a" : `a:${index}`;
  return ["-v", "error", "-threads", "1", "-select_streams", select,
    "-show_frames", "-show_streams", "-show_entries",
    "frame=media_type,stream_index,pts,nb_samples,channels:stream=index,codec_type,sample_rate,channels,time_base:stream_tags=:stream_disposition=:stream_side_data=:frame_tags=:frame_side_data=",
    "-of", "compact=p=1:nk=0", file];
}

function parseAudioTimelineFile(output, stream, overrideTick = null) {
  const parser = createAudioTimelineParser(stream, overrideTick);
  if (parser) {
    for (const line of readEvidenceLines(output)) parser.pushLine(line);
    return parser.finish();
  }
  let metadata;
  for (const line of readEvidenceLines(output)) {
    if (!line.startsWith("stream|")) continue;
    assert.ok(!metadata, "Duplicate native audio stream metadata");
    metadata = compactRow(clockLine(line), "stream", STREAM_FIELDS);
  }
  assert.ok(metadata, "Missing native audio stream metadata");
  return nativeAudioTimeline(metadata, readEvidenceLines(output), stream, overrideTick);
}

// Decode directly to native AVFrame evidence. No PCM encoder/muxer may invent
// DTS or round the original container's rational PTS to a PCM output time base.
function probeAudioTimeline(file, index, stream, ffprobePath, directory, overrideTick = null, evidenceCache = null) {
  assert.ok(Number.isSafeInteger(index) && index >= 0 && index < 256, "Invalid audio ordinal");
  const key = audioTimelineCacheKey(file, index, overrideTick);
  return observeSync(evidenceCache?.timelines, key,
    () => produceAudioTimeline(file, index, stream, ffprobePath, directory, overrideTick));
}

function produceAudioTimeline(file, index, stream, ffprobePath, directory, overrideTick) {
  const owned = fs.mkdtempSync(path.join(directory, ".audio-frame-clock-"));
  let attempt = 0;
  let output = null;
  try {
    const result = repeatRead(() => {
      const candidate = path.join(owned, `frames-${++attempt}.txt`);
      const fd = fs.openSync(candidate, "wx", 0o600);
      let run;
      try {
        // Keep timeout + repeatRead: also called from outputFinalizer via mkvMuxOffsets and mediaOriginalAudioWindow outside verification workers.
        run = spawnSync(ffprobePath, audioProbeArgs(file, index),
          { stdio: ["ignore", fd, "pipe"], encoding: "utf8", timeout: 900000, maxBuffer: 1024 * 1024 });
      } finally { fs.closeSync(fd); }
      if (run.error || run.status !== 0 || unexpectedMediaDiagnostics(run.stderr)) {
        try { fs.rmSync(candidate, { force: true }); }
        catch { /* Best-effort failed-attempt cleanup. */ }
      } else {
        output = candidate;
      }
      return run;
    });
    const unexpected = unexpectedMediaDiagnostics(result.stderr);
    if (result.error || result.status !== 0 || unexpected) {
      throw Error(`Complete native audio frame inspection failed: ${result.error?.message || unexpected.slice(-4000) || result.status}`);
    }
    return parseAudioTimelineFile(output, stream, overrideTick);
  } finally {
    try { fs.rmSync(owned, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
    catch { /* Best-effort temp cleanup; never abort a verified probe on transient tiered-cache ENOTEMPTY/ENOENT. */ }
  }
}

function probeAudioTimelineAsync(file, index, stream, ffprobePath, directory, overrideTick = null, evidenceCache = null) {
  assert.ok(Number.isSafeInteger(index) && index >= 0 && index < 256, "Invalid audio ordinal");
  const key = audioTimelineCacheKey(file, index, overrideTick);
  return observeAsync(evidenceCache?.timelines, key,
    () => produceAudioTimelineAsync(file, index, stream, ffprobePath, directory, overrideTick));
}

// A probe that could not open its input has written no line, so the caller's parser is untouched.
function streamFfprobeLines(...request) { return repeatMissed(() => streamFfprobeLinesOnce(...request)); }

function streamFfprobeLinesOnce(ffprobePath, args, onLine, onFinish) {
  return new Promise((resolve, reject) => {
    let stderr = "", pending = "", settled = false, parseError = null;
    const decoder = new StringDecoder("utf8");
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cancelLimit();
      if (error) return reject(error);
      return resolve(value);
    };
    let child;
    try {
      child = spawn(ffprobePath, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      return reject(error);
    }
    const lifetime = ownProcessLifetime(child);
    const cancelLimit = limitRunningTime(900000, () => {
      parseError ??= Error("Complete native audio frame inspection failed: timeout");
      lifetime.stop();
    });
    const consume = (text) => {
      if (parseError) return;
      pending += text;
      let start = 0, newline;
      while ((newline = pending.indexOf("\n", start)) >= 0) {
        if (newline - start > 64 * 1024) throw Error("Packet evidence line exceeds64KiB");
        onLine(pending.slice(start, newline).replace(/\r$/, ""));
        start = newline + 1;
      }
      if (start > 0) pending = pending.slice(start);
      if (pending.length > 64 * 1024) throw Error("Packet evidence line exceeds64KiB");
    };
    child.stdout.on("data", chunk => {
      try { consume(decoder.write(chunk)); }
      catch (error) { parseError = error; lifetime.kill(); }
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < 16384) stderr += chunk.toString("utf8");
    });
    child.on("error", error => {
      parseError ??= Error(`Complete native audio frame inspection failed: ${error.message}`);
      lifetime.kill();
    });
    child.on("close", async (code, signal) => {
      try { await lifetime.closed; }
      catch (error) { return finish(error); }
      if (parseError) return finish(parseError);
      const unexpected = unexpectedMediaDiagnostics(stderr);
      if (signal || code !== 0 || unexpected) {
        return finish(Error(`Complete native audio frame inspection failed: ${unexpected.slice(-4000) || signal || code}`));
      }
      try {
        const tail = pending + decoder.end();
        if (tail) onLine(tail.replace(/\r$/, ""));
        return finish(null, onFinish());
      } catch (error) {
        return finish(error);
      }
    });
  });
}

function produceAudioTimelineAsync(file, index, stream, ffprobePath, directory, overrideTick) {
  const parser = createAudioTimelineParser(stream, overrideTick);
  if (!parser) {
    return Promise.resolve().then(() => produceAudioTimeline(file, index, stream, ffprobePath, directory, overrideTick));
  }
  return streamFfprobeLines(ffprobePath, audioProbeArgs(file, index), line => parser.pushLine(line), () => parser.finish());
}

function routeMultiAudioLine(raw, byStreamIndex) {
  const line = clockLine(raw);
  if (line === null) return;
  if (line.startsWith("frame|")) {
    const match = line.match(/\|stream_index=(\d+)/);
    if (match) byStreamIndex.get(match[1])?.parser.pushLine(line);
  } else if (line.startsWith("stream|")) {
    const match = line.match(/\|index=(\d+)/);
    if (match) byStreamIndex.get(match[1])?.parser.pushLine(line);
  }
}

async function probeAudioTimelinesBatchAsync(file, entries, ffprobePath, directory, evidenceCache) {
  if (!evidenceCache?.timelines || entries.length <= 1) {
    await Promise.allSettled(entries.map(e => probeAudioTimelineAsync(file, e.index, e.stream, ffprobePath, directory, e.tick, evidenceCache)));
    return;
  }
  const byStreamIndex = new Map();
  const batch = [];
  for (const entry of entries) {
    const key = audioTimelineCacheKey(file, entry.index, entry.tick);
    if (evidenceCache.timelines.has(key)) continue;
    const streamId = String(entry.stream?.index ?? "");
    const parser = createAudioTimelineParser(entry.stream, entry.tick);
    if (!parser || !/^\d+$/.test(streamId) || byStreamIndex.has(streamId)) {
      await Promise.allSettled(entries.map(e => probeAudioTimelineAsync(file, e.index, e.stream, ffprobePath, directory, e.tick, evidenceCache)));
      return;
    }
    const item = { key, parser };
    byStreamIndex.set(streamId, item);
    batch.push(item);
  }
  if (batch.length <= 1) {
    await Promise.allSettled(entries.map(e => probeAudioTimelineAsync(file, e.index, e.stream, ffprobePath, directory, e.tick, evidenceCache)));
    return;
  }
  try {
    const results = await streamFfprobeLines(
      ffprobePath,
      audioProbeArgs(file, null),
      line => routeMultiAudioLine(line, byStreamIndex),
      () => batch.map(({ key, parser }) => [key, parser.finish()]),
    );
    for (const [key, value] of results) {
      if (!evidenceCache.timelines.has(key)) seedObservation(evidenceCache.timelines, key, value);
    }
  } catch {
    // Fall back to independent per-stream probing so per-stream errors are isolated.
    await Promise.allSettled(entries.map(e => probeAudioTimelineAsync(file, e.index, e.stream, ffprobePath, directory, e.tick, evidenceCache)));
  }
}

module.exports = { nativeAudioTimeline, probeAudioTimeline, probeAudioTimelineAsync, probeAudioTimelinesBatchAsync, audioTimelineCacheKey };
