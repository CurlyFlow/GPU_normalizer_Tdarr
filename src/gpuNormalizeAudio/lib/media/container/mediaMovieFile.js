"use strict";

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isoBoxes } = require('./mediaIsoBoxes');
const { fileDigest, fileStamp, openEvidenceFile, assertOrRelocated, sameFileGeneration, canonicalPath } = require('../evidence/mediaEvidenceFiles');

const FAST_MOVIE_STAMP_MIN_BYTES = 32 * 1024 * 1024;
const INSPECTION_ATTEMPTS = 3;
// mergerfs reports the attributes from before a move for up to one second.
const REINSPECTION_DELAY_MS = 1100;

function inspectMovie(file, inspect) {
  assert.ok(canonicalPath(file), 'Movie path is not canonical');
  const { fd, before: statBefore } = openEvidenceFile(file);
  const large = statBefore.size >= BigInt(FAST_MOVIE_STAMP_MIN_BYTES);
  let before = null;
  try {
    if (!large) before = fileDigest(file);
    const bytes = Number(statBefore.size);
    let cached = Buffer.alloc(0), page = -1;
    const reader = isoBoxes((offset, length) => {
      const start = Math.floor(offset / 65536) * 65536;
      if (offset + length <= start + 65536) {
        if (page !== start) {
          cached = Buffer.alloc(Math.min(65536, bytes - start));
          assert.equal(fs.readSync(fd, cached, 0, cached.length, start), cached.length); page = start;
        }
        return cached.subarray(offset - start, offset - start + length);
      }
      const value = Buffer.alloc(length); assert.equal(fs.readSync(fd, value, 0, length, offset), length); return value;
    }, bytes);
    const result = inspect(reader, reader.boxes(0, reader.size));
    if (!assertOrRelocated(file, fd, statBefore, statBefore.size, true)) return { moved: true };
    if (!large) {
      if (before.stamp !== fileStamp(statBefore)) return { moved: true };
      assert.ok(sameFileGeneration(before, fileDigest(file)), 'Movie changed during inspection');
    }
    return { moved: false, result };
  } finally { fs.closeSync(fd); }
}

function withMovie(file, inspect) {
  for (let attempt = 1; attempt <= INSPECTION_ATTEMPTS; attempt += 1) {
    const inspection = inspectMovie(file, inspect);
    if (!inspection.moved) return inspection.result;
    if (attempt < INSPECTION_ATTEMPTS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REINSPECTION_DELAY_MS);
  }
  throw Object.assign(Error('Movie kept moving during inspection'), { code: 'EVIDENCE_MOVING' });
}

module.exports = { withMovie };
