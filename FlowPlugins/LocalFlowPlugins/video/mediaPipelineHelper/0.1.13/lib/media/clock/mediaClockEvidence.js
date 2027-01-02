"use strict";

const assert = require('node:assert/strict');

function* packetRows(lines) {
  let count = 0;
  for (const line of lines) {
    if (!line || line.startsWith('#')) continue;
    const row = line.split(',').map(field => field.trim());
    assert.ok(row.length >= 6, 'Invalid packet evidence');
    if (row.length > 6) {
      const sideData = row[6].match(/^S=([1-9]\d*)$/);
      assert.ok(sideData && Number(sideData[1]) <= 64 && row.length === 7 + Number(sideData[1]) * 2,
        'Invalid packet side-data evidence');
      for (let index = 7; index < row.length; index += 2) {
        assert.match(row[index], /^[1-9]\d*$/);
        assert.match(row[index + 1], /^[a-f0-9]{64}$/);
      }
    }
    for (const field of row.slice(0, 5)) assert.match(field, /^-?\d+$/);
    count++;
    yield row;
  }
  assert.ok(count > 0, 'Missing packet evidence');
}

function packetEvidence(lines) {
  const iterator = lines[Symbol.iterator](), headers = [];
  let first;
  while (!(first = iterator.next()).done) {
    if (!first.value) continue;
    if (!first.value.startsWith('#')) break;
    headers.push(first.value);
  }
  const match = headers.join('\n').match(/^#tb 0:\s*(\d+)\/(\d+)$/m);
  assert.ok(match && BigInt(match[1]) > 0n && BigInt(match[2]) > 0n, 'Invalid time base');
  function* remaining() {
    try {
      if (!first.done) yield first.value;
      let next;
      while (!(next = iterator.next()).done) yield next.value;
    } finally {
      iterator.return?.();
    }
  }
  return { headers: headers.filter(line => !line.startsWith('#tb ')),
    base: { numerator: BigInt(match[1]), denominator: BigInt(match[2]) }, rows: packetRows(remaining()) };
}

function sameTime(left, right) {
  return left.numerator * right.denominator === right.numerator * left.denominator;
}

function subtract(left, right) {
  return { numerator: left.numerator * right.denominator - right.numerator * left.denominator,
    denominator: left.denominator * right.denominator };
}

function packetTime(value, base) {
  return { numerator: BigInt(value) * base.numerator, denominator: base.denominator };
}

function headersMatch(beforeHeaders, afterHeaders, allowEquivalentExtradata) {
  if (beforeHeaders.length === afterHeaders.length
      && beforeHeaders.every((line, index) => line === afterHeaders[index])) return true;
  if (!allowEquivalentExtradata || beforeHeaders.length !== afterHeaders.length) return false;
  let extradataDiffs = 0;
  for (let index = 0; index < beforeHeaders.length; index++) {
    if (beforeHeaders[index] === afterHeaders[index]) continue;
    if (beforeHeaders[index].startsWith('#extradata ') && afterHeaders[index].startsWith('#extradata ')) {
      extradataDiffs += 1;
      continue;
    }
    return false;
  }
  return extradataDiffs === 1 && allowEquivalentExtradata() === true;
}

function videoEvidence(source, output, comparePayload, options = {}) {
  try {
    const before = packetEvidence(source), after = packetEvidence(output);
    if (!headersMatch(before.headers, after.headers, options.allowEquivalentExtradata)) {
      assert.deepEqual(after.headers, before.headers, 'Video configuration changed');
    }
    let offset, pendingDur = null, count = 0, outputDur = null, uniformOutputDur = true, guessed = null, priorDts = null, step = null;
    // A subtitle's duration is its display time; only a frame has a regular step.
    const frames = !before.headers.some(line => /^#media_type 0: (?!video$)/.test(line));
    const matroskaCoarse = before.base.numerator === 1n && before.base.denominator === 1000n
      && after.base.numerator === 1n && after.base.denominator === 1000n;
    const sameBase = before.base.numerator === after.base.numerator
      && before.base.denominator === after.base.denominator;
    const allowDurationCheck = matroskaCoarse || (sameBase && frames);
    while (true) {
      const left = before.rows.next();
      const right = after.rows.next();
      assert.equal(right.done, left.done, 'Video packet count changed');
      if (left.done) break;
      const prior = left.value, next = right.value;
      if (pendingDur) {
        // ISO MP4 `stts` sample_delta is strictly `next.dts - cur.dts` (`row[1]`),
        // whereas B-frame `pts` (`row[2]`) is reordered.
        const nextDts = BigInt(next[1]);
        // Fragmented MP4 has no usable per-packet duration in FFmpeg 7's demuxer, which
        // then reports one frame-rate guess for every packet. The source duration still
        // has to be the real DTS step, and the guess must be uniform (checked at EOF).
        if (frames && nextDts !== pendingDur.expectedNextDts && nextDts === pendingDur.sourceNextDts) {
          guessed ??= { nextDts, expectedNextDts: pendingDur.expectedNextDts };
        } else assert.equal(nextDts, pendingDur.expectedNextDts, 'Video packet duration changed');
        pendingDur = null;
      }
      offset ??= subtract(packetTime(next[1], after.base), packetTime(prior[1], before.base));
      assert.equal(next[0], prior[0]);
      assert.equal(next[4], prior[4], 'Video packet/frame size changed');
      if (comparePayload) assert.deepEqual(next.slice(5), prior.slice(5), 'Video packet payload changed');
      count++;
      if (priorDts !== null && (step === null || BigInt(next[1]) - priorDts < step)) step = BigInt(next[1]) - priorDts;
      priorDts = BigInt(next[1]);
      outputDur ??= next[3];
      uniformOutputDur &&= next[3] === outputDur;
      const sameDur = sameTime(packetTime(next[3], after.base), packetTime(prior[3], before.base));
      if (!sameDur) {
        assert.ok(allowDurationCheck && BigInt(next[3]) > 0n, 'Video packet duration changed');
        pendingDur = { expectedNextDts: BigInt(next[1]) + BigInt(next[3]),
          sourceNextDts: BigInt(next[1]) + BigInt(prior[3]), priorDur: BigInt(prior[3]), nextDur: BigInt(next[3]) };
      }
      for (const field of [1, 2]) {
        assert.ok(sameTime(subtract(packetTime(next[field], after.base), packetTime(prior[field], before.base)), offset),
          'Video DTS/PTS drift');
      }
    }
    if (pendingDur) {
      // No later DTS proves the last duration. FFmpeg shortens it by the start offset on
      // every MP4 copy, so the output may also state one regular frame step again: the
      // shortest one, because the last gap of a variable frame rate can be seconds.
      const allowedEof = matroskaCoarse
        ? (pendingDur.nextDur <= pendingDur.priorDur * 2n + 2n || (frames && step !== null && pendingDur.nextDur <= step + 1n))
        : (pendingDur.nextDur <= pendingDur.priorDur
          || (step !== null && pendingDur.priorDur < step && pendingDur.nextDur <= step + 1n));
      assert.ok(pendingDur.priorDur > 0n && pendingDur.nextDur > 0n && allowedEof, 'Video packet duration changed');
    }
    if (guessed && !uniformOutputDur) {
      assert.equal(guessed.nextDts, guessed.expectedNextDts, 'Video packet duration changed');
    }
    assert.ok(offset !== undefined, 'Missing packet evidence');
    return { offset, count };
  } finally {
    source.return?.();
    output.return?.();
  }
}

function copiedVideoShift(source, output, options = {}) {
  return videoEvidence(source, output, true, options).offset;
}

// Fast packet-copy timeline verification for NVENC-transcoded video without
// full software rawvideo decoding or a duplicate reference encode.
function transformedPacketShift(source, output) {
  try {
    const before = packetEvidence(source), after = packetEvidence(output);
    const collectPts = (evidence) => {
      const pts = [];
      for (const row of evidence.rows) pts.push(BigInt(row[2]));
      pts.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return pts;
    };
    const beforePts = collectPts(before), afterPts = collectPts(after);
    assert.equal(afterPts.length, beforePts.length, 'Video packet count changed');
    let offset = null;
    for (let index = 0; index < beforePts.length; index++) {
      const shift = subtract(packetTime(afterPts[index], after.base), packetTime(beforePts[index], before.base));
      offset ??= shift;
      assert.ok(sameTime(shift, offset), 'Video PTS drift');
    }
    return offset;
  } finally {
    source.return?.();
    output.return?.();
  }
}

function copiedVideoOffset(source, output) {
  const shift = copiedVideoShift(source.split('\n'), output.split('\n'));
  return Number(shift.numerator) / Number(shift.denominator);
}

// Encoded payload proof only. Presentation/decode clocks and valid windows are
// independent obligations; deliberately changed timestamps cannot pass those here.
function comparePacketPayloads(source, output, { sideData = true } = {}) {
  const end = sideData ? undefined : 6;
  try {
    const before = packetEvidence(source), after = packetEvidence(output);
    let packets = 0;
    while (true) {
      const left = before.rows.next(), right = after.rows.next();
      assert.equal(right.done, left.done, 'Encoded packet count changed');
      if (left.done) break;
      assert.equal(right.value[0], left.value[0], 'Encoded stream changed');
      assert.deepEqual(right.value.slice(4, end), left.value.slice(4, end), 'Encoded packet payload changed');
      packets++;
    }
    return { packets };
  } finally {
    source.return?.();
    output.return?.();
  }
}

function createAudioTimelineAccumulator(rate, tick = null) {
  assert.ok(Number.isSafeInteger(rate) && rate > 0, 'Invalid native audio rate');
  const coarseTick = tick && typeof tick.numerator === 'bigint' && typeof tick.denominator === 'bigint'
    && tick.numerator > 0n && tick.denominator > 0n
    && tick.numerator * BigInt(rate) > tick.denominator ? tick : null;
  const segments = [];
  const positiveGaps = [];
  let samples = 0n;
  let previousEnd = null;
  let previousStart = null;
  let hasBackwardPts = false;
  let hasBackwardStart = false;
  let anchorDriftFrames = 0;
  let lastAlignedDrift = null;
  const withinTicks = (diff, maxTicks) => {
    const absNum = diff.numerator < 0n ? -diff.numerator : diff.numerator;
    return absNum * coarseTick.denominator <= maxTicks * coarseTick.numerator * diff.denominator;
  };
  const projectEnd = (anchor, totalSamples) => ({
    numerator: anchor.start.numerator * BigInt(rate) + (totalSamples - anchor.samples) * anchor.start.denominator,
    denominator: anchor.start.denominator * BigInt(rate),
  });
  const smallerAbs = (left, right) => {
    const lNum = left.numerator < 0n ? -left.numerator : left.numerator;
    const rNum = right.numerator < 0n ? -right.numerator : right.numerator;
    return lNum * right.denominator < rNum * left.denominator;
  };
  const recordSegment = (segSamples, segStart, stepDelta) => {
    assert.ok(segments.length < 100000, 'Too many audio discontinuities');
    segments.push({ samples: segSamples, start: segStart });
    if (stepDelta && stepDelta.numerator < 0n) hasBackwardPts = true;
    else if (stepDelta && stepDelta.numerator > 0n) positiveGaps.push({ samples: segSamples, start: segStart, delta: stepDelta });
  };
  return {
    push({ start: rawStart, frameSamples }) {
      assert.ok(typeof frameSamples === 'bigint' && frameSamples > 0n, 'Invalid decoded audio frame size');
      // Multi-AU Matroska TrueHD blocks can omit explicit packet PTS (`N/A`) on the
      // second 40-sample MLP access unit; advance linearly from `previousEnd` and
      // verify continuity against the next explicitly timestamped frame.
      if (rawStart === null) {
        assert.ok(previousEnd !== null, 'First decoded audio frame lacks PTS');
      }
      const start = rawStart ?? previousEnd;
      assert.ok(typeof start.numerator === 'bigint' && typeof start.denominator === 'bigint'
        && start.denominator > 0n, 'Invalid native audio PTS');
      if (previousStart !== null && subtract(start, previousStart).numerator < 0n) {
        hasBackwardStart = true;
      }
      let continuous = false;
      let stepDelta = null;
      if (previousEnd !== null) {
        const delta = subtract(start, previousEnd);
        stepDelta = delta;
        if (!coarseTick) {
          continuous = delta.numerator === 0n;
        } else {
          const anchor = segments[segments.length - 1];
          const anchorDelta = subtract(start, projectEnd(anchor, samples));
          const withinAnchor1 = withinTicks(anchorDelta, 1n);
          anchorDriftFrames = withinAnchor1 ? 0 : anchorDriftFrames + 1;
          // Coarse container timebases (e.g. Matroska 1/1000s) quantize frame PTS
          // onto `coarseTick`; Matroska lacing (<= 8 frames) can accumulate sub-tick
          // truncation before snapping back onto the segment's linear clock. Sustained
          // drift (> 1 tick from anchor past a lace window, at EOF, or > 8 ticks) is
          // a real timeline stretch/slip and opens a new segment so clock transport
          // keeps every frame and EOF within 1 tick of the original.
          if (withinTicks(delta, 2n)) {
            const aligned = samples % 1024n === 0n && (start.numerator * BigInt(rate)) % start.denominator === 0n;
            const sustainedDrift = anchorDriftFrames > 16 && aligned;
            continuous = withinAnchor1 || (withinTicks(anchorDelta, 8n) && !sustainedDrift);
            if (!continuous) stepDelta = anchorDelta;
            else if (anchorDelta.numerator === 0n) lastAlignedDrift = null;
            else if (aligned) lastAlignedDrift = { samples, start, delta: anchorDelta };
          } else {
            continuous = withinTicks(anchorDelta, 2n);
            if (continuous) {
              anchorDriftFrames = 0;
              lastAlignedDrift = null;
            }
          }
        }
      }
      if (!continuous) {
        anchorDriftFrames = 0;
        lastAlignedDrift = null;
        recordSegment(samples, start, stepDelta);
      }
      previousStart = start;
      previousEnd = { numerator: start.numerator * BigInt(rate) + frameSamples * start.denominator,
        denominator: start.denominator * BigInt(rate) };
      samples += frameSamples;
    },
    finish() {
      assert.ok(samples > 0n, 'Missing decoded audio frames');
      if (coarseTick && hasBackwardPts && anchorDriftFrames > 0 && lastAlignedDrift) {
        const anchor = segments[segments.length - 1];
        if (lastAlignedDrift.samples > anchor.samples
            && smallerAbs(subtract(previousEnd, projectEnd(lastAlignedDrift, samples)),
              subtract(previousEnd, projectEnd(anchor, samples)))) {
          recordSegment(lastAlignedDrift.samples, lastAlignedDrift.start, lastAlignedDrift.delta);
        }
      }
      const result = coarseTick ? { samples, segments, rate, coarseTick } : { samples, segments, rate };
      if (hasBackwardPts) result.hasBackwardPts = true;
      if (hasBackwardStart) result.hasBackwardStart = true;
      if (positiveGaps.length) result.positiveGaps = positiveGaps;
      if (previousEnd !== null) result.lastEnd = previousEnd;
      return result;
    },
  };
}

function decodedAudioTimeline(frames, rate, tick = null) {
  const accumulator = createAudioTimelineAccumulator(rate, tick);
  for (const frame of frames) accumulator.push(frame);
  return accumulator.finish();
}

function audioTimeline(lines, channels, rate, sampleBytes) {
  assert.ok(Number.isSafeInteger(channels) && channels > 0 && Number.isSafeInteger(rate) && rate > 0);
  assert.ok(sampleBytes === 4 || sampleBytes === 8, 'Invalid comparison sample width');
  const { base, rows } = packetEvidence(lines);
  function* frames() {
    for (const row of rows) {
      assert.equal(row[0], '0', 'Unexpected audio stream');
      assert.equal(row[1], row[2], 'Decoded audio DTS differs from PTS');
      const width = BigInt(sampleBytes) * BigInt(channels);
      const bytes = BigInt(row[4]), frameSamples = bytes / width;
      assert.ok(frameSamples > 0n && frameSamples * width === bytes, 'Invalid decoded PCM frame size');
      assert.ok(sameTime(packetTime(row[3], base), { numerator: frameSamples, denominator: BigInt(rate) }),
        'Decoded audio sample duration changed');
      yield { start: packetTime(row[2], base), frameSamples };
    }
  }
  return decodedAudioTimeline(frames(), rate);
}

// copyTail: extra trailing samples a packet copy may decode (audioSampleCounts
// DECODER_TRIMMED_PACKET_SAMPLES). Such a source start is only known to its container tick.
// The caller sets it only for a source whose own clock is that coarse.
function compareAudioTimelines(before, after, offset, expectedDecodedSamples = null, copyTail = null) {
    const coarseTick = before.coarseTick || after.coarseTick || null;
    const sameWithinTick = (left, right) => {
      if (sameTime(left, right)) return true;
      if (!coarseTick) return false;
      const delta = subtract(left, right);
      const absNum = delta.numerator < 0n ? -delta.numerator : delta.numerator;
      return absNum * coarseTick.denominator <= coarseTick.numerator * delta.denominator;
    };
    const firstShift = subtract(after.segments[0].start, before.segments[0].start);
    assert.ok(copyTail === null ? sameTime(firstShift, offset) : sameWithinTick(firstShift, offset),
      `Audio timeline changed relative to video at first sample: ${firstShift.numerator}/${firstShift.denominator}s, expected ${offset.numerator}/${offset.denominator}s`);
    const tail = copyTail !== null && after.rate === before.rate ? after.samples - before.samples : 0n;
    if (expectedDecodedSamples === null) {
      assert.ok((tail > 0n && tail < copyTail) || sameTime({ numerator: after.samples, denominator: BigInt(after.rate) },
        { numerator: before.samples, denominator: BigInt(before.rate) }),
      `Decoded audio timeline duration changed: original=${before.samples}/${before.rate}s candidate=${after.samples}/${after.rate}s`);
    } else {
      assert.equal(after.samples, expectedDecodedSamples,
        `Normalized audio decoded samples differ: expected=${expectedDecodedSamples} candidate=${after.samples}`);
    }
    // Coarse MKV sources with backward/overlapping PTS get clamped monotonically (+1/rate ticks)
    // during MKV->MP4 copy by movenc, multiplying intermediate segments. Accept only when source
    // itself is coarse and backward, candidate is monotonically non-decreasing with clamped
    // overlapping ticks, decoded sample count + start/end span match, and zero new/widened/shifted
    // positive forward gaps were introduced.
    if (before.coarseTick && before.hasBackwardPts && expectedDecodedSamples === null
        && !after.hasBackwardStart && after.hasBackwardPts) {
      assert.ok(before.lastEnd && after.lastEnd, 'Missing audio timeline endpoint');
      const expectedEndShift = tail > 0n
        ? { numerator: offset.numerator * BigInt(after.rate) + tail * offset.denominator,
          denominator: offset.denominator * BigInt(after.rate) }
        : offset;
      const endShift = subtract(after.lastEnd, before.lastEnd);
      assert.ok(sameWithinTick(endShift, expectedEndShift),
        `Audio timeline end changed relative to video: ${endShift.numerator}/${endShift.denominator}s, expected ${expectedEndShift.numerator}/${expectedEndShift.denominator}s`);
      const beforeGaps = before.positiveGaps || [];
      const afterGaps = after.positiveGaps || [];
      const isMidLaceAnchorSnap = (() => {
        let beforeSegCursor = 0;
        let afterSegCursor = 0;
        return (gap) => {
          if (before.rate !== after.rate) return false;
          if (gap.delta.numerator * coarseTick.denominator > 8n * coarseTick.numerator * gap.delta.denominator) {
            return false;
          }
          while (beforeSegCursor + 1 < before.segments.length
            && before.segments[beforeSegCursor + 1].samples <= gap.samples) {
            beforeSegCursor += 1;
          }
          const beforeSeg = before.segments[beforeSegCursor];
          if (!beforeSeg) return false;
          while (afterSegCursor + 1 < after.segments.length
            && after.segments[afterSegCursor + 1].samples < gap.samples) {
            afterSegCursor += 1;
          }
          const afterSeg = after.segments[afterSegCursor];
          if (!afterSeg || afterSeg.samples <= beforeSeg.samples || afterSeg.samples >= gap.samples) {
            return false;
          }
          const expectedBefore = {
            numerator: beforeSeg.start.numerator * BigInt(before.rate)
              + (gap.samples - beforeSeg.samples) * beforeSeg.start.denominator,
            denominator: beforeSeg.start.denominator * BigInt(before.rate),
          };
          const diff = subtract(subtract(gap.start, expectedBefore), offset);
          const absNum = diff.numerator < 0n ? -diff.numerator : diff.numerator;
          return absNum * coarseTick.denominator <= 2n * coarseTick.numerator * diff.denominator;
        };
      })();
      let cursor = 0;
      for (const gap of afterGaps) {
        while (cursor < beforeGaps.length
          && beforeGaps[cursor].samples * BigInt(after.rate) < gap.samples * BigInt(before.rate)) {
          cursor += 1;
        }
        const prior = beforeGaps[cursor];
        const matchesPrior = prior && sameTime({ numerator: gap.samples, denominator: BigInt(after.rate) },
          { numerator: prior.samples, denominator: BigInt(before.rate) });
        if (!matchesPrior) {
          assert.ok(isMidLaceAnchorSnap(gap), `Audio forward gap added at sample ${gap.samples}`);
          continue;
        }
        const shift = subtract(gap.start, prior.start);
        assert.ok(sameWithinTick(shift, offset),
          `Audio forward gap shifted at sample ${gap.samples}: ${shift.numerator}/${shift.denominator}s, expected ${offset.numerator}/${offset.denominator}s`);
        const growth = subtract(gap.delta, prior.delta);
        assert.ok(growth.numerator <= 0n || sameWithinTick(gap.delta, prior.delta),
          `Audio forward gap widened at sample ${gap.samples}`);
        cursor += 1;
      }
      return { samples: String(after.samples), segments: after.segments.length };
    }
    const describe = timeline => JSON.stringify(timeline.segments.slice(0, 8).map(segment => ({
      sample: String(segment.samples), rate: timeline.rate,
      pts: `${segment.start.numerator}/${segment.start.denominator}`,
    })));
    assert.equal(after.segments.length, before.segments.length,
      `Audio discontinuity count changed; original=${describe(before)} candidate=${describe(after)}`);
    for (let index = 1; index < before.segments.length; index++) {
      assert.ok(sameTime({ numerator: after.segments[index].samples, denominator: BigInt(after.rate) },
        { numerator: before.segments[index].samples, denominator: BigInt(before.rate) }), 'Audio gap moved within content');
      const shift = subtract(after.segments[index].start, before.segments[index].start);
      assert.ok(sameWithinTick(shift, offset),
        `Audio timeline changed relative to video at sample ${before.segments[index].samples}: ${shift.numerator}/${shift.denominator}s, expected ${offset.numerator}/${offset.denominator}s`);
    }
    return { samples: String(after.samples), segments: before.segments.length };
}

function compareAudioTimeline(source, output, sourceSpec, outputSpec, offset) {
  try {
    return compareAudioTimelines(audioTimeline(source, sourceSpec.channels, sourceSpec.rate, sourceSpec.sampleBytes),
      audioTimeline(output, outputSpec.channels, outputSpec.rate, outputSpec.sampleBytes), offset);
  } finally {
    source.return?.();
    output.return?.();
  }
}

module.exports = { videoEvidence, copiedVideoShift, transformedPacketShift, copiedVideoOffset, compareAudioTimeline,
  createAudioTimelineAccumulator, decodedAudioTimeline, compareAudioTimelines, comparePacketPayloads };
