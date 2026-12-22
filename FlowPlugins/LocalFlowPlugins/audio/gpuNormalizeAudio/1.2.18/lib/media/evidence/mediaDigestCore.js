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

function sameStats(before, after, keys) {
  return keys.every(key => before[key] === after[key]);
}

function wasAtomicallyRelocated(before, afterFd, afterPath, bytes = before.size) {
  return BigInt(bytes) === before.size
    && afterFd.isFile() && afterPath.isFile()
    && afterFd.nlink === 0n
    && sameStats(before, afterFd, ["dev", "ino", "size", "mtimeNs", "mode", "uid", "gid"])
    && (afterPath.dev !== before.dev || afterPath.ino !== before.ino)
    && sameStats(before, afterPath, ["size", "mtimeNs", "mode", "nlink", "uid", "gid"]);
}

function isStrictlyStable(before, after, bytes) {
  return after.isFile() && fileStamp(before) === fileStamp(after)
    && sameStats(before, after, ["mode", "nlink", "uid", "gid"])
    && BigInt(bytes) === before.size;
}

function assertOrRelocated(file, fd, before, bytes = before.size, allowRelocation = false) {
  const afterFd = fs.fstatSync(fd, { bigint: true });
  const afterPath = fs.lstatSync(file, { bigint: true });
  if (isStrictlyStable(before, afterFd, bytes) && isStrictlyStable(before, afterPath, bytes)) {
    return true;
  }
  if (allowRelocation && wasAtomicallyRelocated(before, afterFd, afterPath, bytes)) {
    return false;
  }
  throw Error("Evidence input changed while reading");
}

function assertStableEvidenceFile(file, fd, before, bytes = before.size) {
  assertOrRelocated(file, fd, before, bytes, false);
}

function readEvidenceBufferOnce(file, options, allowRelocation) {
  const { fd, before } = openEvidenceFile(file, options);
  try {
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
    let bytes = 0, read;
    while (bytes < buffer.length && (read = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null)) > 0) bytes += read;
    const settled = assertOrRelocated(file, fd, before, bytes, allowRelocation);
    const data = buffer.subarray(0, bytes);
    return { settled, data, identity: { sha256: crypto.createHash("sha256").update(data).digest("hex"), bytes, stamp: fileStamp(before) } };
  } finally { fs.closeSync(fd); }
}

function readEvidenceBuffer(file, options) {
  if (!Number.isSafeInteger(options?.maxBytes) || options.maxBytes < 0) throw Error("A finite evidence byte bound is required");
  const first = readEvidenceBufferOnce(file, options, true);
  if (first.settled) return { data: first.data, identity: first.identity };
  const second = readEvidenceBufferOnce(file, options, false);
  if (second.identity.bytes !== first.identity.bytes || second.identity.sha256 !== first.identity.sha256) {
    throw Error("Evidence input changed while reading");
  }
  return { data: second.data, identity: second.identity };
}

function fileDigestOnce(file, options, allowRelocation) {
  const { fd, before } = openEvidenceFile(file, options);
  try {
    const hash = crypto.createHash("sha256"), buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    let bytes = 0, read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
    const settled = assertOrRelocated(file, fd, before, bytes, allowRelocation);
    return { settled, sha256: hash.digest("hex"), bytes, stamp: fileStamp(before) };
  } finally {
    fs.closeSync(fd);
  }
}

function fileDigest(file, options) {
  const first = fileDigestOnce(file, options, true);
  if (first.settled) return { sha256: first.sha256, bytes: first.bytes, stamp: first.stamp };
  const second = fileDigestOnce(file, options, false);
  if (second.bytes !== first.bytes || second.sha256 !== first.sha256) {
    throw Error("Evidence input changed while reading");
  }
  return { sha256: second.sha256, bytes: second.bytes, stamp: second.stamp };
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
    if (!assertOrRelocated(file, fd, before, before.size, true)) return null;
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

module.exports = { fileStamp, fileDigest, confirmFileDigest, tryConfirmStamp, openEvidenceFile, assertStableEvidenceFile, assertOrRelocated, wasAtomicallyRelocated, readEvidenceBuffer };
