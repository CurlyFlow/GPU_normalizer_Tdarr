"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { fileDigest } = require("./mediaEvidenceFiles");
const { repeatRead } = require("../../ownedProcessLifetime");

const MAX_DECODER_CACHE_ENTRIES = 64;
const decoderIdentityCache = new Map();

function statKey(file) {
  const stat = fs.statSync(file, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function cloneDecoderIdentity(value) {
  return { ...value, native: value.native ? { ...value.native } : null };
}

function decoderIdentity(command) {
  const candidates = command.includes(path.sep) ? [command]
    : (process.env.PATH || "").split(path.delimiter).map(directory => path.join(directory, command));
  const executable = candidates.find(candidate => {
    try { fs.accessSync(candidate, fs.constants.X_OK); return fs.statSync(candidate).isFile(); } catch { return false; }
  });
  if (!executable) throw new Error("Cannot resolve the audio decoder executable");
  const resolved = fs.realpathSync(executable);
  const resolvedStat = statKey(resolved);
  const wrapperReceipt = `${resolved}.decoder.json`;
  const hasWrapper = fs.existsSync(wrapperReceipt);
  const wrapperStat = hasWrapper ? statKey(wrapperReceipt) : null;
  let receipt = null;
  let nativeStat = null;
  if (hasWrapper) {
    receipt = JSON.parse(fs.readFileSync(wrapperReceipt, "utf8"));
    nativeStat = typeof receipt?.native_executable === "string" ? statKey(receipt.native_executable) : null;
  }
  const cacheKey = hasWrapper
    ? `${resolved}\0${resolvedStat}\0w:${wrapperStat}\0${receipt?.native_executable || ""}\0${nativeStat || ""}`
    : `${resolved}\0${resolvedStat}\0no-wrapper`;
  const cached = decoderIdentityCache.get(cacheKey);
  if (cached) return cloneDecoderIdentity(cached);

  const executableIdentity = fileDigest(resolved);
  let native = null;
  if (hasWrapper) {
    if (receipt.wrapper_sha256 !== executableIdentity.sha256) throw new Error("FFmpeg wrapper changed after attestation");
    const digest = fileDigest(receipt.native_executable);
    native = { executable: receipt.native_executable, sha256: digest.sha256, bytes: digest.bytes };
  } else {
    const fd = fs.openSync(resolved, "r"), magic = Buffer.alloc(4);
    try { fs.readSync(fd, magic, 0, 4, 0); } finally { fs.closeSync(fd); }
    if (!magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) throw new Error("Unattested non-native FFmpeg launcher");
  }
  const version = repeatRead(() => spawnSync(command, ["-version"], { encoding: "utf8", timeout: 30000, maxBuffer: 50 * 1024 * 1024 }));
  if (version.error || version.status !== 0 || !version.stdout) throw new Error("Cannot identify the audio decoder");
  const identity = { executable: resolved, sha256: executableIdentity.sha256, bytes: executableIdentity.bytes, native, version: version.stdout };
  if (decoderIdentityCache.size >= MAX_DECODER_CACHE_ENTRIES) {
    decoderIdentityCache.delete(decoderIdentityCache.keys().next().value);
  }
  decoderIdentityCache.set(cacheKey, identity);
  return cloneDecoderIdentity(identity);
}

module.exports = { decoderIdentity };
