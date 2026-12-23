"use strict";

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isoBoxes } = require('./mediaIsoBoxes');
const { fileDigest, fileStamp, openEvidenceFile, assertStableEvidenceFile, sameFileGeneration, wasAtomicallyRelocated } = require('../evidence/mediaEvidenceFiles');

const FAST_MOVIE_STAMP_MIN_BYTES = 32 * 1024 * 1024;

function withMovie(file, inspect, allowRelocation = true) {
  assert.equal(fs.realpathSync(file), file, 'Movie path is not canonical');
  const { fd, before: statBefore } = openEvidenceFile(file);
  const large = statBefore.size >= BigInt(FAST_MOVIE_STAMP_MIN_BYTES);
  let before = null;
  let retry = false;
  try {
    if (!large) {
      before = fileDigest(file);
      assert.equal(fileStamp(fs.fstatSync(fd, { bigint: true })), before.stamp, 'Movie changed before inspection');
    }
    const bytes = large ? Number(statBefore.size) : before.bytes;
    const expectedStamp = large ? fileStamp(statBefore) : before.stamp;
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
    const afterFd = fs.fstatSync(fd, { bigint: true });
    const afterPath = fs.lstatSync(file, { bigint: true });
    if (allowRelocation && wasAtomicallyRelocated(statBefore, afterFd, afterPath, statBefore.size)) {
      if (large) retry = true;
      else {
        assert.ok(sameFileGeneration(before, fileDigest(file)), 'Movie changed during inspection');
        return result;
      }
    } else {
      assert.equal(fileStamp(afterFd), expectedStamp, 'Open movie changed during inspection');
      if (large) assertStableEvidenceFile(file, fd, statBefore, statBefore.size);
      else assert.ok(sameFileGeneration(before, fileDigest(file)), 'Movie changed during inspection');
      return result;
    }
  } finally { fs.closeSync(fd); }
  if (retry) return withMovie(file, inspect, false);
}

module.exports = { withMovie };
