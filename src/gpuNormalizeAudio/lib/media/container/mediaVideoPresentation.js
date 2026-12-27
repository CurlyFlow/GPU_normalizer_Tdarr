"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { openToRead } = require("../evidence/mediaDigestCore");
const { withMovie } = require("./mediaMovieFile");
const { movieTracks } = require("./mediaMovieTracks");
const { matroskaVideoDefaultDuration } = require("./mediaMatroskaTracks");

function storedVideoPresentation(file, ordinal) {
  return withMovie(file, (reader, top) => {
    if (top.some(box => box.type === "moof")) return null;
    const track = [...movieTracks(reader, top).tracks.values()].filter(item => item.kind === "vide")[ordinal];
    assert.ok(track, "Missing stored video track");
    const { one, full, read } = reader;
    const durations = [], offsets = [];
    for (const [type, values] of [["stts", durations], ["ctts", offsets]]) {
      const box = one(track.table, type, type === "ctts");
      if (!box) continue;
      const info = full(box), count = Number(read(box, box.start + 4, 4));
      assert.ok(info.flags === 0 && (type !== "stts" || info.version === 0)
        && count > 0 && count <= 1000000 && box.start + 8 + count * 8 === box.end, "Invalid video timing table");
      for (let index = 0; index < count; index++) {
        const at = box.start + 8 + index * 8, length = Number(read(box, at, 4));
        const value = read(box, at + 4, 4, type === "ctts" && info.version === 1);
        assert.ok(length > 0 && values.length + length <= 10000000
          && (type !== "stts" || value > 0n), "Invalid video timing run");
        for (let sample = 0; sample < length; sample++) values.push(value);
      }
    }
    const stsz = one(track.table, "stsz");
    assert.equal(read(stsz, stsz.start + 8, 4), BigInt(durations.length), "Video timing coverage differs");
    assert.ok(!offsets.length || offsets.length === durations.length, "Video composition coverage differs");
    let dts = track.presentationShift;
    const samples = durations.map((duration, index) => {
      const sample = { dts, pts: dts + (offsets[index] || 0n) }; dts += duration; return sample;
    });
    const order = [...samples].sort((a, b) => a.pts < b.pts ? -1 : a.pts > b.pts ? 1 : 0);
    assert.ok(order.length > 0 && track.declaredEnd, "Missing exact video presentation window");
    const end = track.declaredEnd.numerator * track.rate;
    assert.equal(end % track.declaredEnd.denominator, 0n, "Video endpoint is not representable");
    const endpoint = end / track.declaredEnd.denominator;
    order.forEach((sample, index) => {
      sample.duration = (order[index + 1]?.pts ?? endpoint) - sample.pts;
      sample.isLast = index === order.length - 1;
      assert.ok(sample.duration > 0n, "Overlapping or empty video composition times");
    });
    return { rate: track.rate, samples, endpoint };
  });
}

// MOV with CTTS exposes no native packet duration (mov_finalize_packet); its
// parser guesses codec cadence. Prove actual composition intervals from stored
// STTS+CTTS+edit tables, not that guessed field. Every native DTS/PTS still matches.
function promotedVideoPackets(sourceFile, candidateFile, sourceOrdinal, candidateOrdinal, source, output) {
  const defaults = matroskaVideoDefaultDuration(sourceFile, sourceOrdinal);
  if (defaults === null) return { source, output };
  const fd = openToRead(candidateFile), magic = Buffer.alloc(8);
  try { assert.equal(fs.readSync(fd, magic, 0, 8, 0), 8); } finally { fs.closeSync(fd); }
  if (magic.toString("ascii", 4) !== "ftyp") return { source, output };
  const native = storedVideoPresentation(candidateFile, candidateOrdinal);
  if (!native) return { source, output };
  function* canonical(lines, original) {
    let base = null, index = 0, shift = null, originalEnd = null;
    for (const line of lines) {
      if (!line || line.startsWith("#")) {
        const match = line?.match(/^#tb 0:\s*(\d+)\/(\d+)$/);
        if (match) base = { n: BigInt(match[1]), d: BigInt(match[2]) };
        yield line; continue;
      }
      const row = line.split(",").map(field => field.trim()), sample = native.samples[index++];
      assert.ok(base?.n > 0n && base.d > 0n && sample, "Stored video sample coverage differs");
      const ticks = value => {
        const numerator = value * base.d;
        assert.equal(numerator % (native.rate * base.n), 0n, "Stored video time is not exactly representable");
        return numerator / (native.rate * base.n);
      };
      shift ??= original ? ticks(sample.dts) - BigInt(row[1]) : 0n;
      assert.equal(BigInt(row[1]) + shift, ticks(sample.dts), "Stored video DTS differs");
      assert.equal(BigInt(row[2]) + shift, ticks(sample.pts), "Stored video PTS differs");
      const duration = ticks(sample.duration);
      const subMs = base.d > 1000n * base.n;
      if (original) {
        const before = BigInt(row[3]), denominator = 1000000000n * base.n;
        const low = defaults * base.d / denominator, high = (defaults * base.d + denominator - 1n) / denominator;
        const minDefault = subMs && low > 1n ? low - 1n : low;
        const maxDefault = subMs ? high + 1n : high;
        const withinDefault = value => value >= minDefault && value <= maxDefault;
        const absDiff = (a, b) => (a > b ? a - b : b - a);
        assert.ok(before === duration
          || (withinDefault(before) && (!sample.isLast || withinDefault(duration)))
          || (subMs && sample.isLast && absDiff(duration, before) <= 1n),
        "Original video presentation duration changed");
        const end = BigInt(row[2]) + before;
        if (originalEnd === null || end > originalEnd) originalEnd = end;
      }
      row[3] = String(duration);
      yield row.join(", ");
    }
    assert.equal(index, native.samples.length, "Stored video sample coverage differs");
    if (original) {
      const expectedEnd = native.endpoint * base.d / (native.rate * base.n);
      const endpointDelta = originalEnd + shift - expectedEnd;
      // Preserve exact endpoint matching on 1/1000 ticks; allow ±1 source tick rounding
      // on sub-millisecond timebases (e.g. 1/20000 Matroska DefaultDuration rounding).
      const endpointTolerance = base.d > 1000n * base.n ? 1n : 0n;
      assert.ok((endpointDelta < 0n ? -endpointDelta : endpointDelta) <= endpointTolerance,
        "Original video presentation endpoint changed");
    }
  }
  return { source: canonical(source, true), output: canonical(output, false) };
}

module.exports = { storedVideoPresentation, promotedVideoPackets };
