"use strict";

const assert = require('node:assert/strict');
const { withMovie } = require('../container/mediaMovieFile');
const { movieTracks, declaredPresentationEnd } = require('../container/mediaMovieTracks');
const { inspectFragmentIndex } = require('../container/mediaFragmentIndex');

const AAC_OBJECT_TYPES = new Set([0x40, 0x66, 0x67, 0x68]);

// 'mp4a' also carries DTS, MP3 and other MPEG-4 systems audio; esds names the codec.
// Returns null for AAC (or an entry without esds), else the non-AAC sample entry label.
function mp4aObjectType(reader, entry) {
  const { read, boxes } = reader, version = Number(read(entry, entry.start + 8, 2));
  assert.ok(version <= 2, 'Unsupported audio sample description version');
  const esds = boxes(entry.start + 28 + [0, 16, 36][version], entry.end).filter(box => box.type === 'esds');
  assert.ok(esds.length <= 1, 'Duplicate audio elementary stream descriptor');
  if (!esds.length) return null;
  const box = esds[0];
  let cursor = box.start + 4;
  const descriptor = tag => {
    assert.equal(Number(read(box, cursor, 1)), tag, 'Invalid audio elementary stream descriptor');
    cursor += 1;
    let length = 0, byte;
    for (let count = 0; count < 4; count++) {
      byte = Number(read(box, cursor++, 1)); length = length * 128 + (byte & 0x7f);
      if (!(byte & 0x80)) break;
    }
    assert.ok(!(byte & 0x80) && cursor + length <= box.end, 'Invalid audio elementary stream descriptor');
  };
  descriptor(0x03);
  const flags = Number(read(box, cursor + 2, 1));
  cursor += 3 + (flags & 0x80 ? 2 : 0);
  if (flags & 0x40) cursor += 1 + Number(read(box, cursor, 1));
  if (flags & 0x20) cursor += 2;
  descriptor(0x04);
  const objectType = Number(read(box, cursor, 1));
  return AAC_OBJECT_TYPES.has(objectType) ? null : `mp4a:0x${objectType.toString(16).padStart(2, '0')}`;
}

function readStoredSoundWindow(reader, track, requireAac) {
  const { one, read, full } = reader;
  const stts = one(track.table, 'stts'), entries = Number(read(stts, stts.start + 4, 4));
  assert.deepEqual(full(stts), { version: 0, flags: 0 });
  assert.ok(entries > 0 && entries <= 1000000 && stts.start + 8 + 8 * entries === stts.end,
    `Invalid audio duration table (track=${track.id}, entries=${entries}, bytes=${stts.end - stts.start})`);
  let samples = 0n, decode = 0n, firstDuration, lastDuration;
  const durationRuns = [];
  for (let index = 0; index < entries; index++) {
    const cursor = stts.start + 8 + 8 * index, count = read(stts, cursor, 4), duration = read(stts, cursor + 4, 4);
    assert.ok(count > 0n && duration > 0n && (samples += count) <= 10000000n, 'Invalid audio sample duration');
    if (firstDuration === undefined) firstDuration = duration;
    lastDuration = duration; decode += count * duration;
    const previous = durationRuns.at(-1);
    if (previous?.duration === String(duration)) previous.count = String(BigInt(previous.count) + count);
    else durationRuns.push({ count: String(count), duration: String(duration) });
  }
  const ctts = one(track.table, 'ctts', true);
  if (ctts) {
    const info = full(ctts), count = Number(read(ctts, ctts.start + 4, 4));
    assert.ok(count <= 1000000 && ctts.start + 8 + count * 8 === ctts.end);
    let covered = 0n;
    for (let index = 0; index < count; index++) {
      const cursor = ctts.start + 8 + index * 8, length = read(ctts, cursor, 4);
      assert.ok(length > 0n); covered += length;
      assert.equal(read(ctts, cursor + 4, 4, info.version === 1), 0n,
        requireAac ? 'Input AAC is not composition-continuous' : 'Input audio is not composition-continuous');
    }
    assert.equal(covered, samples, 'Input composition coverage differs');
  }
  const stsz = one(track.table, 'stsz');
  assert.deepEqual(full(stsz), { version: 0, flags: 0 });
  assert.equal(read(stsz, stsz.start + 8, 4), samples, 'Audio size/duration sample coverage differs');
  assert.equal(stsz.end - stsz.start, read(stsz, stsz.start + 4, 4) ? 12 : 12 + 4 * Number(samples));
  return { id: track.id, kind: track.kind, rate: String(track.rate), samples: String(samples), mediaTime: String(track.mediaTime),
    presentationShift: String(track.presentationShift), first: { pts: '0', duration: String(firstDuration) },
    last: { pts: String(decode - lastDuration), duration: String(lastDuration) },
    presentationEnd: String(decode + track.presentationShift), maxPresentationEnd: String(decode + track.presentationShift),
    declaredEnd: declaredPresentationEnd(track, decode + track.presentationShift), durationRuns };
}

function inspectStoredSoundTracks(file, { requireAac = true } = {}) {
  return withMovie(file, (reader, top) => {
    const { one, read, full, boxes } = reader, result = [];
    for (const track of movieTracks(reader, top).tracks.values()) {
      if (track.kind !== 'soun') continue;
      const stsd = one(track.table, 'stsd');
      assert.deepEqual(full(stsd), { version: 0, flags: 0 });
      assert.equal(read(stsd, stsd.start + 4, 4), 1n, 'Multiple audio descriptions are not admitted');
      const [entry, ...extra] = boxes(stsd.start + 8, stsd.end);
      assert.ok(entry && !extra.length, 'Missing or duplicate audio sample entry');
      const sampleEntry = entry.type === 'mp4a' ? mp4aObjectType(reader, entry) : entry.type;
      if (sampleEntry && requireAac) { result.push({ id: track.id, kind: track.kind, sampleEntry }); continue; }
      const window = readStoredSoundWindow(reader, track, requireAac);
      result.push(sampleEntry ? { ...window, sampleEntry } : window);
    }
    if (requireAac) assert.ok(result.some(track => !track.sampleEntry), 'Missing AAC sample tables');
    else assert.ok(result.length > 0, 'Missing audio sample tables');
    return result;
  });
}

// Stored AAC tables, including admitted non-LC timing runs. This is not a carrier plan.
// A non-AAC sound track keeps its ordinal as { id, kind, sampleEntry } without a window;
// every window consumer refuses it through aacWindow().
function inspectStoredAacWindows(file) { return inspectStoredSoundTracks(file, { requireAac: true }); }
function inspectStoredSoundWindows(file) { return inspectStoredSoundTracks(file, { requireAac: false }); }

function aacWindow(track) {
  assert.ok(track && !track.sampleEntry, `Audio window is not stored AAC (${track?.sampleEntry || 'missing'})`);
  return track;
}

// Carrier inputs still require complete LC frames, independent of copy-window checks.
function inspectAudioWindows(file) {
  const tracks = inspectStoredAacWindows(file).map(aacWindow);
  for (const track of tracks) track.durationRuns.forEach((run, index) => {
    assert.ok(run.duration === '1024' || (index === track.durationRuns.length - 1 && run.count === '1'
      && BigInt(run.duration) <= 1024n), 'Input AAC sample durations are not a complete LC frame sequence');
  });
  return tracks;
}

function validateDeclaredWindow(value) {
  const times = ['input', 'output', 'shift'].map(key => {
    const time = value?.[key];
    assert.ok(time && typeof time.numerator === 'string' && /^-?\d{1,80}$/.test(time.numerator)
      && typeof time.denominator === 'string' && /^[1-9]\d{0,79}$/.test(time.denominator), 'Missing exact declared audio window');
    return { n: BigInt(time.numerator), d: BigInt(time.denominator) };
  });
  const [before, after, shift] = times;
  assert.equal((after.n * before.d - before.n * after.d) * shift.d,
    shift.n * before.d * after.d, 'Declared audio presentation window changed');
}

function compareDeclaredWindows(before, after, shift) {
  const declared = { input: before.declaredEnd, output: after.declaredEnd,
    shift: { numerator: String(shift), denominator: before.rate } };
  validateDeclaredWindow(declared);
  return declared;
}

function compareTransportWindows(input, fragments, plans) {
  const output = fragments.tracks.filter(track => track.kind === 'soun');
  assert.equal(input.length, output.length, 'Audio window coverage differs');
  return input.map((before, index) => {
    const after = output[index], plan = plans[index].plan, events = plan.segments;
    assert.equal(before.id, after.id); assert.equal(before.rate, after.rate); assert.equal(Number(before.rate), plan.rate);
    assert.equal(BigInt(before.samples), BigInt(after.samples), 'Encoded sample count changed');
    assert.equal(before.mediaTime, after.mediaTime, 'AAC priming edit changed');
    const initial = BigInt(events[0].pts) - BigInt(plan.inputStart);
    const lastEvent = events.at(-1), tail = BigInt(lastEvent.pts) - BigInt(lastEvent.sample) - BigInt(plan.inputStart);
    assert.equal(BigInt(after.first.pts) + BigInt(after.presentationShift),
      BigInt(before.first.pts) + BigInt(before.presentationShift) + initial, 'First encoded presentation differs');
    assert.equal(after.last.duration, before.last.duration, 'Terminal encoded sample duration changed');
    assert.equal(BigInt(after.presentationEnd), BigInt(before.presentationEnd) + tail, 'Terminal presentation window changed');
    const maximum = events.reduce((end, event, eventIndex) => {
      const boundary = BigInt(events[eventIndex + 1]?.sample ?? plan.samples);
      const duration = eventIndex === events.length - 1 ? BigInt(before.last.duration) : 1024n;
      const actual = BigInt(event.pts) + boundary - BigInt(event.sample) - 1024n + duration;
      return end === null || actual > end ? actual : end;
    }, null);
    assert.equal(BigInt(after.maxPresentationEnd), maximum, 'Maximum presentation window changed');
    const normalizedEof = plans[index].normalizedEof;
    if (normalizedEof) {
      const codedTicks = before.durationRuns.reduce((sum, run) => sum + BigInt(run.count) * BigInt(run.duration), 0n);
      assert.equal(codedTicks - BigInt(before.mediaTime), BigInt(normalizedEof.validSamples),
        'Normalized transport input extent differs from valid count domain');
    }
    const declared = compareDeclaredWindows(
      normalizedEof ? { ...before, declaredEnd: plans[index].declaredEnd } : before, after, tail);
    return { id: after.id, status: 'pass', declared, inputEnd: before.presentationEnd, outputEnd: after.presentationEnd,
      lastDuration: after.last.duration, priming: after.mediaTime };
  });
}

function movieAudioPresentation(file, inspectWindows) {
  const fragmented = withMovie(file, (_reader, top) => top.some(box => box.type === 'moof'));
  const index = fragmented ? inspectFragmentIndex(file) : null;
  return { tracks: index ? index.tracks.filter(track => track.kind === 'soun') : inspectWindows(file), index };
}

function audioPresentation(file) { return movieAudioPresentation(file, inspectAudioWindows); }
function storedAudioPresentation(file) { return movieAudioPresentation(file, inspectStoredAacWindows); }
function storedSoundPresentation(file) { return movieAudioPresentation(file, inspectStoredSoundWindows); }

function compareWindowTracks(input, output, tracks) {
  assert.equal(input.length, tracks.length); assert.equal(output.length, tracks.length);
  return input.map((stored, ordinal) => {
    const before = aacWindow(stored), after = aacWindow(output[ordinal]), track = tracks[ordinal];
    assert.equal(before.id, track.sourceTrackId); assert.equal(after.id, String(track.streamIndex + 1));
    for (const key of ['rate', 'mediaTime']) assert.equal(before[key], after[key], `Preserved audio ${key} changed`);
    assert.equal(BigInt(before.samples), BigInt(after.samples));
    assert.deepEqual(before.durationRuns, after.durationRuns, 'Stored audio duration sequence changed');
    const shift = track.shift;
    assert.equal(BigInt(after.first.pts) + BigInt(after.presentationShift),
      BigInt(before.first.pts) + BigInt(before.presentationShift) + shift, 'Preserved first audio presentation changed');
    for (const key of ['presentationEnd', 'maxPresentationEnd']) {
      assert.equal(BigInt(after[key]), BigInt(before[key]) + shift, `Preserved audio ${key} changed`);
    }
    const declared = compareDeclaredWindows(before, after, shift);
    return { id: after.id, status: 'pass', declared, inputEnd: before.presentationEnd, outputEnd: after.presentationEnd,
      lastDuration: after.last.duration, priming: after.mediaTime };
  });
}

function comparePreservedWindows(input, output, plans) {
  return compareWindowTracks(input, output, plans.map(track => ({ sourceTrackId: track.sourceTrackId,
    streamIndex: track.streamIndex, shift: BigInt(track.plan.segments[0].pts) - BigInt(track.plan.inputStart) })));
}

function compareStageAudioWindows(input, output, streamIndexes, offset) {
  assert.equal(input.length, streamIndexes.length);
  assert.ok(typeof offset.numerator === 'bigint' && typeof offset.denominator === 'bigint' && offset.denominator > 0n);
  return compareWindowTracks(input, output, input.map((track, index) => {
    const ticks = offset.numerator * BigInt(track.rate);
    assert.equal(ticks % offset.denominator, 0n, 'Audio window shift is not exactly representable');
    return { sourceTrackId: track.id, streamIndex: streamIndexes[index], shift: ticks / offset.denominator };
  }));
}

module.exports = { inspectAudioWindows, compareTransportWindows, audioPresentation, comparePreservedWindows,
  storedAudioPresentation, storedSoundPresentation, compareStageAudioWindows, validateDeclaredWindow, aacWindow };
