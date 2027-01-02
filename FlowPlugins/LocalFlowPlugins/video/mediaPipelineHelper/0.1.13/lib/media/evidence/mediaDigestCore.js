"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const { errno } = require("node:os").constants;

const STAMP_CONFIRM_MIN_BYTES = 32 * 1024 * 1024;
const STAMP_CONFIRM_MIN_AGE_NS = 250_000_000n;
const MOVING_ATTEMPTS = 5;
const MOVING_DELAY_MS = 20;
// Before each repeated read. mergerfs may report the attributes from before a move for a second.
const REREAD_DELAYS_MS = [0, 50, 250, 1100];

// Node reports 64-bit device and inode numbers signed; FUSE unions (mergerfs) use the
// top bit. Stamps carry them unsigned, as the kernel and Python's os.stat do.
function fileStamp(stat) {
  return ["dev", "ino", "size", "mtimeNs", "ctimeNs"].map(key => String(
    key === "dev" || key === "ino" ? BigInt.asUintN(64, BigInt(stat[key])) : stat[key])).join(":");
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// While the tiered cache swaps a file, its path is missing or stale for an instant.
function whileMoving(attempt) {
  for (let left = MOVING_ATTEMPTS - 1; ; left -= 1) {
    try { return attempt(); }
    catch (error) { if (!left || ![errno.ENOENT, errno.ESTALE].includes(-error.errno)) throw error; }
    pause(MOVING_DELAY_MS);
  }
}

// existsSync answers "no" in that instant, and the caller silently takes another path.
function fileExists(file) {
  try { return Boolean(whileMoving(() => fs.statSync(file))); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return false; throw error; }
}

const fileStat = file => whileMoving(() => fs.statSync(file));
const openToRead = file => whileMoving(() => fs.openSync(file, "r"));

// Reads again until one read was quiet. Bytes that differ between two reads are a change, not a move.
function settledRead(readOnce) {
  let earlier = null;
  for (const delay of [null, ...REREAD_DELAYS_MS]) {
    if (delay) pause(delay);
    const { settled, ...read } = readOnce();
    if (earlier && (read.bytes !== earlier.bytes || read.sha256 !== earlier.sha256)) {
      throw Error("Evidence input changed while reading");
    }
    if (settled) return read;
    earlier = read;
  }
  throw Object.assign(Error("Evidence input kept moving while reading"), { code: "EVIDENCE_MOVING" });
}

// An absolute path without links or detours that names an existing file or directory.
function canonicalPath(file) {
  return typeof file === "string" && !file.includes("\0") && path.isAbsolute(file)
    && path.resolve(file) === file && whileMoving(() => fs.realpathSync(file)) === file;
}

function openEvidenceFile(file, options) {
  return whileMoving(() => openEvidenceFileOnce(file, options));
}

function openEvidenceFileOnce(file, { maxBytes = Infinity, privateFile = false } = {}) {
  if (maxBytes !== Infinity && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw Error("Invalid evidence byte bound");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw Error("Evidence input is not a regular file");
    if (maxBytes !== Infinity && before.size > BigInt(maxBytes)) throw Error("Evidence input exceeds its byte bound");
    if (privateFile && (before.nlink > 1n || before.uid !== BigInt(process.geteuid())
        || (before.mode & 0o077n) !== 0n || !canonicalPath(file))) {
      throw Error("Private evidence ownership or canonical path is unsafe");
    }
    return { fd, before };
  } catch (error) { fs.closeSync(fd); throw error; }
}

function sameStats(before, after, keys) {
  return keys.every(key => before[key] === after[key]);
}

// The tiered cache moves a file: same path, bytes and mtime. Inode, ctime and link count (0 for an
// instant) then differ between any two looks and prove nothing; the reader compares the content.
function maybeRelocated(before, after, bytes) {
  return after.isFile() && BigInt(bytes) === before.size
    && sameStats(before, after, ["size", "mtimeNs", "mode", "uid", "gid"]);
}

function isStrictlyStable(before, after, bytes) {
  return after.isFile() && before.nlink > 0n && fileStamp(before) === fileStamp(after)
    && sameStats(before, after, ["mode", "nlink", "uid", "gid"])
    && BigInt(bytes) === before.size;
}

function assertOrRelocated(file, fd, before, bytes = before.size, allowRelocation = false) {
  const afterFd = whileMoving(() => fs.fstatSync(fd, { bigint: true }));
  const afterPath = whileMoving(() => fs.lstatSync(file, { bigint: true }));
  if (isStrictlyStable(before, afterFd, bytes) && isStrictlyStable(before, afterPath, bytes)) {
    return true;
  }
  if (allowRelocation && [afterFd, afterPath].every(after => maybeRelocated(before, after, bytes))) {
    return false;
  }
  throw Error("Evidence input changed while reading");
}

function assertStableEvidenceFile(file, fd, before, bytes = before.size) {
  assertOrRelocated(file, fd, before, bytes, false);
}

function readEvidenceBufferOnce(file, options) {
  const { fd, before } = openEvidenceFile(file, options);
  try {
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
    let bytes = 0, read;
    while (bytes < buffer.length && (read = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null)) > 0) bytes += read;
    const settled = assertOrRelocated(file, fd, before, bytes, true);
    const data = buffer.subarray(0, bytes);
    return { settled, data, sha256: crypto.createHash("sha256").update(data).digest("hex"), bytes, stamp: fileStamp(before) };
  } finally { fs.closeSync(fd); }
}

function readEvidenceBuffer(file, options) {
  if (!Number.isSafeInteger(options?.maxBytes) || options.maxBytes < 0) throw Error("A finite evidence byte bound is required");
  const { data, sha256, bytes, stamp } = settledRead(() => readEvidenceBufferOnce(file, options));
  return { data, identity: { sha256, bytes, stamp } };
}

function fileDigestOnce(file, options) {
  const { fd, before } = openEvidenceFile(file, options);
  try {
    const hash = crypto.createHash("sha256"), buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    let bytes = 0, read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
    const settled = assertOrRelocated(file, fd, before, bytes, true);
    return { settled, sha256: hash.digest("hex"), bytes, stamp: fileStamp(before) };
  } finally {
    fs.closeSync(fd);
  }
}

function fileDigest(file, options) {
  return settledRead(() => fileDigestOnce(file, options));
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

module.exports = { whileMoving, canonicalPath, fileExists, fileStat, openToRead, fileStamp, fileDigest, confirmFileDigest, tryConfirmStamp, openEvidenceFile, assertStableEvidenceFile, assertOrRelocated, readEvidenceBuffer };
