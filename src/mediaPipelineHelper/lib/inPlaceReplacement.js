"use strict";

const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { IN_PLACE_REJECTION_ACTIONS } = require("./pipelineSettings");

const COPY_CHUNK_BYTES = 1024 * 1024;
const IGNORED_DIR_SYNC_CODES = new Set(["EINVAL", "EBADF", "EPERM", "EISDIR"]);
const IGNORED_SOURCE_UNLINK_CODES = new Set(["ENOENT", "EACCES"]);

function requireCanonicalRegularFile(filePath, label, { nonEmpty = false } = {}) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(filePath) !== filePath) {
    throw new Error(`In-place ${label} must be a canonical regular non-symlink file`);
  }
  if (nonEmpty && stat.size <= 0) {
    throw new Error(`In-place ${label} is empty; refusing replacement`);
  }
  return stat;
}

function copyStreamVerified(sourcePath, tempPath, sourceSize, mode) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let srcFd = null;
  let dstFd = null;
  let copiedBytes = 0;
  try {
    srcFd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    dstFd = fs.openSync(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      mode,
    );
    while (true) {
      const read = fs.readSync(srcFd, buffer, 0, COPY_CHUNK_BYTES, null);
      if (read === 0) break;
      let offset = 0;
      while (offset < read) {
        offset += fs.writeSync(dstFd, buffer, offset, read - offset);
      }
      hash.update(buffer.subarray(0, read));
      copiedBytes += read;
    }
    const finalSourceStat = fs.fstatSync(srcFd);
    if (finalSourceStat.size !== copiedBytes || copiedBytes !== sourceSize) {
      throw new Error(`In-place copy size mismatch (copied=${copiedBytes}, expected=${sourceSize})`);
    }
    fs.fsyncSync(dstFd);
    return { copiedBytes, digest: hash.digest("hex") };
  } finally {
    if (dstFd !== null) fs.closeSync(dstFd);
    if (srcFd !== null) fs.closeSync(srcFd);
  }
}

function syncDirectoryBestEffort(dirPath) {
  let dirFd = null;
  try {
    dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(dirFd);
  } catch (err) {
    if (!err || !IGNORED_DIR_SYNC_CODES.has(err.code)) throw err;
  } finally {
    if (dirFd !== null) fs.closeSync(dirFd);
  }
}

function replaceFileInPlaceAtomic({ args, sourcePath, originalPath }) {
  if (typeof sourcePath !== "string" || !sourcePath || typeof originalPath !== "string" || !originalPath) {
    throw new Error("In-place replacement requires source and original file paths");
  }
  if (sourcePath === originalPath) {
    args.jobLog("In-place library file unchanged; original preserved.");
    return { outputFileObj: args.inputFileObj, outputNumber: 1, variables: args.variables };
  }
  const sourceStat = requireCanonicalRegularFile(sourcePath, "source", { nonEmpty: true });
  const originalStat = requireCanonicalRegularFile(originalPath, "original");
  const originalDir = path.dirname(originalPath);
  const newPath = path.join(originalDir, path.basename(sourcePath));
  if (newPath !== originalPath) {
    try {
      fs.lstatSync(newPath);
      throw new Error(`In-place replacement refuses to overwrite existing unrelated file: ${path.basename(newPath)}`);
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  }
  const tempPath = path.join(originalDir, `.${path.basename(newPath)}.opx-replace-${process.pid}-${randomUUID()}.tmp`);
  let tempCreated = false;
  let renamed = false;
  try {
    const mode = (originalStat.mode & 0o666) || 0o644;
    tempCreated = true;
    const { copiedBytes, digest } = copyStreamVerified(sourcePath, tempPath, sourceStat.size, mode);
    if (fs.lstatSync(tempPath).size !== sourceStat.size || fs.lstatSync(sourcePath).size !== sourceStat.size) {
      throw new Error("In-place replacement verification failed before atomic rename");
    }
    fs.renameSync(tempPath, newPath);
    renamed = true;
    syncDirectoryBestEffort(originalDir);
    if (newPath !== originalPath) {
      fs.unlinkSync(originalPath);
    }
    try {
      fs.unlinkSync(sourcePath);
    } catch (err) {
      if (!err || !IGNORED_SOURCE_UNLINK_CODES.has(err.code)) throw err;
    }
    args.jobLog(`Atomically replaced in-place library file: ${path.basename(newPath)} (${copiedBytes} bytes, sha256=${digest.slice(0, 12)}).`);
    return { outputFileObj: { _id: newPath }, outputNumber: 1, variables: args.variables };
  } catch (err) {
    if (tempCreated && !renamed) {
      fs.rmSync(tempPath, { force: true });
    }
    throw err;
  }
}

function handleInPlaceRejection({ args, originalPath, rejection, action = "skip" }) {
  if (!IN_PLACE_REJECTION_ACTIONS.includes(action)) {
    throw new Error(`Invalid in-place rejection action: ${action}`);
  }
  const reason = String(rejection?.reason || "rejected");
  if (action === "error") {
    throw new Error(`In-place library audio rejected (${reason}); original file left untouched.`);
  }
  if (action === "skip") {
    args.jobLog(`In-place library audio rejected (${reason}); leaving original file untouched.`);
    return {
      outputFileObj: { _id: originalPath },
      outputNumber: 2,
      variables: { ...args.variables, removeFromTdarr: false },
    };
  }
  if (args.librarySettings?.folderToFolderConversion !== false) {
    throw new Error("In-place rejection delete requires an in-place library without output folder");
  }
  if (typeof originalPath !== "string" || !path.isAbsolute(originalPath)) {
    throw new Error("In-place rejection delete requires an absolute original file path");
  }
  const libraryRoot = String(args.librarySettings?.folder || "").trim();
  if (!libraryRoot || !path.isAbsolute(libraryRoot)) {
    throw new Error("In-place rejection delete requires a valid library root");
  }
  const declaredOriginal = args.originalLibraryFile?._id;
  if (typeof declaredOriginal !== "string" || declaredOriginal !== originalPath) {
    throw new Error("In-place rejection delete refuses mismatched original file identity");
  }
  if (typeof rejection?.inputFileId !== "string" || rejection.inputFileId !== originalPath) {
    throw new Error("In-place rejection delete refuses mismatched rejection input identity");
  }
  const realRoot = fs.realpathSync(libraryRoot);
  const stat = requireCanonicalRegularFile(originalPath, "original");
  if (stat.nlink !== 1) {
    throw new Error(`In-place rejection delete refuses hardlinked file (nlink=${stat.nlink})`);
  }
  const rel = path.relative(realRoot, originalPath);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("In-place rejection delete refuses file outside library root");
  }
  fs.unlinkSync(originalPath);
  syncDirectoryBestEffort(path.dirname(originalPath));
  args.jobLog(`In-place library audio rejected (${reason}); deleted rejected file ${path.basename(originalPath)} and requested Tdarr removal.`);
  return {
    outputFileObj: { _id: originalPath },
    outputNumber: 2,
    variables: { ...args.variables, removeFromTdarr: true },
  };
}

module.exports = { handleInPlaceRejection, replaceFileInPlaceAtomic };
