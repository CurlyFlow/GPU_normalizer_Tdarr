"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { openToRead, whileMoving } = require("../evidence/mediaDigestCore");

// Metadata only. Skip media extents; never load clusters or infer timing from fps.
function matroskaVideoDefaultDuration(file, ordinal) {
  const fd = openToRead(file);
  try {
    const size = whileMoving(() => fs.fstatSync(fd)).size;
    const bytes = (at, length) => {
      assert.ok(at >= 0 && length > 0 && length <= 16 && at + length <= size, "Invalid Matroska metadata extent");
      const value = Buffer.alloc(length);
      assert.equal(fs.readSync(fd, value, 0, length, at), length, "Truncated Matroska metadata");
      return value;
    };
    if (bytes(0, 4).toString("hex") !== "1a45dfa3") return null;
    const vint = (at, id = false) => {
      const first = bytes(at, 1)[0];
      let width = 1;
      while (!(first & (0x80 >> (width - 1)))) assert.ok(++width <= 8, "Invalid Matroska VINT");
      const raw = bytes(at, width);
      let value = BigInt(id ? first : first & (0xff >> width));
      for (let index = 1; index < width; index++) value = value * 256n + BigInt(raw[index]);
      return { width, value };
    };
    let count = 0;
    function* children(start, end) {
      while (start < end) {
        assert.ok(++count <= 10000, "Excessive Matroska metadata");
        const id = vint(start, true), length = vint(start + id.width);
        const payload = start + id.width + length.width;
        const unknown = length.value === (1n << BigInt(7 * length.width)) - 1n;
        const next = unknown ? end : payload + Number(length.value);
        assert.ok(Number.isSafeInteger(next) && next >= payload && next <= end, "Invalid Matroska element extent");
        yield { id: id.value, start: payload, end: next };
        start = next;
      }
    }
    const top = children(0, size), header = top.next().value;
    const docType = [...children(header.start, header.end)].find(box => box.id === 0x4282n);
    if (!docType || bytes(docType.start, docType.end - docType.start).toString() !== "matroska") return null;
    const segment = [...top].find(box => box.id === 0x18538067n);
    assert.ok(segment, "Missing Matroska segment");
    let tracks;
    for (const box of children(segment.start, segment.end)) if (box.id === 0x1654ae6bn) { tracks = box; break; }
    assert.ok(tracks, "Missing Matroska tracks");
    const unsigned = box => {
      const raw = bytes(box.start, box.end - box.start);
      assert.ok(raw.length <= 8, "Invalid Matroska unsigned integer");
      return BigInt(`0x${raw.toString("hex")}`);
    };
    let video = 0;
    for (const entry of children(tracks.start, tracks.end)) {
      if (entry.id !== 0xaen) continue;
      const fields = [...children(entry.start, entry.end)], type = fields.find(box => box.id === 0x83n);
      assert.ok(type, "Missing Matroska track type");
      if (unsigned(type) !== 1n || video++ !== ordinal) continue;
      const duration = fields.filter(box => box.id === 0x23e383n);
      assert.ok(duration.length <= 1, "Duplicate Matroska default duration");
      const value = duration.length ? unsigned(duration[0]) : null;
      assert.ok(value === null || value > 0n, "Invalid Matroska default duration");
      return value;
    }
    throw Error("Missing Matroska video ordinal");
  } finally { fs.closeSync(fd); }
}

module.exports = { matroskaVideoDefaultDuration };
