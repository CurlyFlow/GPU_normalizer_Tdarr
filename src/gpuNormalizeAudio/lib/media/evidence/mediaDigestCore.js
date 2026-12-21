"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");

const STAMP_CONFIRM_MIN_BYTES = 32 * 1024 * 1024;
const STAMP_CONFIRM_MIN_AGE_NS = 250_000_000n;

// Node reports 64-bit device and inode numbers signed; FUSE unions (mergerfs) use the
// top bit. Stamps carry them unsigned, as the kernel and Python's os.stat do.
function fileStamp(stat) {
  return ["dev", "ino", "size", "mtimeNs", "ctimeNs"].map(key => String(
    key === "dev" || key === "ino" ? BigInt.asUintN(64, BigInt(stat[key])) : stat[key])).join(":");
}

function openEvidenceFile(file, { maxBytes = Infinity, privateFile = false } = {}) {
  if (maxBytes !== Infinity && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw Error("Invalid evidence byte bound");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw Error("Evidence input is not a regular file");
    if (maxBytes !== Infinity && before.size > BigInt(maxBytes)) throw Error("Evidence input exceeds its byte bound");
    if (privateFile && (before.nlink !== 1n || before.uid !== BigInt(process.geteuid())
        || (before.mode & 0o077n) !== 0n || fs.realpathSync(file) !== file)) {
      throw Error("Private evidence ownership or canonical path is unsafe");
    }
    return { fd, before };
  } catch (error) { fs.closeSync(fd); throw error; }
}

function assertStableEvidenceFile(file, fd, before, bytes = before.size) {
  for (const after of [fs.fstatSync(fd, { bigint: true }), fs.lstatSync(file, { bigint: true })]) {
    if (!after.isFile() || fileStamp(before) !== fileStamp(after)
        || ["mode", "nlink", "uid", "gid"].some(key => before[key] !== after[key]) || BigInt(bytes) !== before.size) {
      throw Error("Evidence input changed while reading");
    }
  }
}

function readEvidenceBuffer(file, options) {
  if (!Number.isSafeInteger(options?.maxBytes) || options.maxBytes < 0) throw Error("A finite evidence byte bound is required");
  const { fd, before } = openEvidenceFile(file, options);
  try {
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
    let bytes = 0, read;
    while (bytes < buffer.length && (read = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null)) > 0) bytes += read;
    assertStableEvidenceFile(file, fd, before, bytes);
    const data = buffer.subarray(0, bytes);
    return { data, identity: { sha256: crypto.createHash("sha256").update(data).digest("hex"), bytes, stamp: fileStamp(before) } };
  } finally { fs.closeSync(fd); }
}

function fileDigest(file, options) {
  const { fd, before } = openEvidenceFile(file, options);
  try {
    const hash = crypto.createHash("sha256"), buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    let bytes = 0, read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
    assertStableEvidenceFile(file, fd, before, bytes);
    return { sha256: hash.digest("hex"), bytes, stamp: fileStamp(before) };
  } finally {
    fs.closeSync(fd);
  }
}

function tryConfirmStamp(file, expectedIdentity, options) {
  if (!expectedIdentity || options?.renamed
      || typeof expectedIdentity.stamp !== "string"
      || typeof expectedIdentity.sha256 !== "string"
      || !Number.isSafeInteger(expectedIdentity.bytes)
      || expectedIdentity.bytes < STAMP_CONFIRM_MIN_BYTES) {
    return null;
  }
  const { fd, before } = openEvidenceFile(file, options);
  try {
    assertStableEvidenceFile(file, fd, before, before.size);
    const stamp = fileStamp(before);
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    if (before.size === BigInt(expectedIdentity.bytes)
        && stamp === expectedIdentity.stamp
        && nowNs - before.ctimeNs > STAMP_CONFIRM_MIN_AGE_NS
        && nowNs - before.mtimeNs > STAMP_CONFIRM_MIN_AGE_NS) {
      return { sha256: expectedIdentity.sha256, bytes: expectedIdentity.bytes, stamp };
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function confirmFileDigest(file, expectedIdentity, options) {
  return tryConfirmStamp(file, expectedIdentity, options) || fileDigest(file, options);
}

module.exports = { fileStamp, fileDigest, confirmFileDigest, tryConfirmStamp, openEvidenceFile, assertStableEvidenceFile, readEvidenceBuffer };
