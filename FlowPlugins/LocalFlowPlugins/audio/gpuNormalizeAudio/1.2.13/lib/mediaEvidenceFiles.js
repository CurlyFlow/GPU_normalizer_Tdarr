"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const { Worker } = require("node:worker_threads");
const { promisify } = require("node:util");
const { fileStamp, fileDigest, confirmFileDigest, tryConfirmStamp, openEvidenceFile, assertStableEvidenceFile, readEvidenceBuffer } = require("./mediaDigestCore");
require("./mediaDigestWorker");

const WORKER_DIGEST_MIN_BYTES = 8 * 1024 * 1024;
const readAsync = promisify(fs.read);

function fileDigestInWorker(file) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "mediaDigestWorker.js"), { workerData: { file } });
    let settled = false;
    worker.once("message", (digest) => { settled = true; resolve(digest); });
    worker.once("error", (err) => { if (!settled) { settled = true; reject(err); } });
    worker.once("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Digest worker exited unexpectedly with code ${code}`));
      }
    });
  });
}

async function fileDigestAsync(file) {
  const probe = await fs.promises.lstat(file, { bigint: true });
  if (!probe.isFile()) throw new Error("Evidence input is not a regular file");
  if (probe.size >= BigInt(WORKER_DIGEST_MIN_BYTES)) {
    return await fileDigestInWorker(file);
  }
  const { fd, before } = openEvidenceFile(file);
  try {
    const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    while (true) {
      const { bytesRead } = await readAsync(fd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    assertStableEvidenceFile(file, fd, before, bytes);
    return { sha256: hash.digest('hex'), bytes, stamp: fileStamp(before) };
  } finally {
    fs.closeSync(fd);
  }
}

function* readEvidenceLines(file) {
  const { fd, before } = openEvidenceFile(file, { maxBytes: 4 * 1024 * 1024 * 1024 });
  try {
    const size = Number(before.size);
    if (size <= 0) throw new Error('Packet evidence is empty or exceeds4GiB');
    const buffer = Buffer.allocUnsafe(64 * 1024), decoder = new StringDecoder('utf8');
    let pending = '', bytes = 0, read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      bytes += read;
      if (bytes > size) throw new Error('Packet evidence changed while reading');
      pending += decoder.write(buffer.subarray(0, read));
      let start = 0, newline;
      while ((newline = pending.indexOf('\n', start)) >= 0) {
        if (newline - start > 64 * 1024) throw new Error('Packet evidence line exceeds64KiB');
        yield pending.slice(start, newline).replace(/\r$/, '');
        start = newline + 1;
      }
      if (start > 0) pending = pending.slice(start);
      if (pending.length > 64 * 1024) throw new Error('Packet evidence line exceeds64KiB');
    }
    pending += decoder.end();
    if (bytes !== size) throw new Error('Incomplete packet evidence read');
    assertStableEvidenceFile(file, fd, before, bytes);
    if (pending) yield pending.replace(/\r$/, '');
  } finally {
    fs.closeSync(fd);
  }
}

function sameFileGeneration(expected, actual, renamed = false) {
  return typeof expected?.stamp === "string" && typeof actual?.stamp === "string"
    && /^\d+:\d+:\d+:-?\d+:-?\d+$/.test(expected.stamp) && /^\d+:\d+:\d+:-?\d+:-?\d+$/.test(actual.stamp)
    && expected.bytes === actual.bytes && expected.sha256 === actual.sha256
    && (renamed ? expected.stamp.split(":").slice(0, 4).join(":") === actual.stamp.split(":").slice(0, 4).join(":")
      : expected.stamp === actual.stamp);
}

function receiptEvidence(file) {
  const { data, identity } = readEvidenceBuffer(file, { maxBytes: 4 * 1024 * 1024, privateFile: true });
  const value = JSON.parse(data.toString("utf8"));
  if (value?.receiptPath !== file) throw Error("Media receipt path differs from its private retained evidence");
  return { value, identity };
}

function retainedReceipt(value) {
  const file = value?.receiptPath, actual = receiptEvidence(file);
  if (JSON.stringify(actual.value) !== JSON.stringify(value)) {
    throw Error("Media receipt differs from its private retained evidence");
  }
  return { file, identity: actual.identity };
}

function writePrivateReceipt(root, prefix, value) {
  if (!/^[a-z-]+$/.test(prefix) || fs.realpathSync(root) !== root) throw Error("Invalid private evidence location");
  const directory = fs.mkdtempSync(path.join(root, `.${prefix}-`));
  const receipt = { ...value, receiptPath: path.join(directory, "receipt.json") };
  const fd = fs.openSync(receipt.receiptPath, "wx", 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(receipt)}\n`); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  for (const parent of [directory, root]) {
    const descriptor = fs.openSync(parent, "r");
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  }
  return receipt;
}

function readRetainedReceipt(binding) {
  if (!binding || Object.keys(binding).sort().join() !== "file,identity") throw Error("Retained receipt generation changed");
  const actual = receiptEvidence(binding.file);
  if (!sameFileGeneration(binding.identity, actual.identity)) {
    throw Error("Retained receipt changed while reading");
  }
  return actual.value;
}

async function confirmFileDigestAsync(file, expectedIdentity, options) {
  return tryConfirmStamp(file, expectedIdentity, options) || await fileDigestAsync(file);
}

module.exports = { fileStamp, fileDigest, fileDigestAsync, confirmFileDigest, confirmFileDigestAsync, openEvidenceFile, assertStableEvidenceFile, readEvidenceLines, sameFileGeneration, retainedReceipt, writePrivateReceipt, readRetainedReceipt };
