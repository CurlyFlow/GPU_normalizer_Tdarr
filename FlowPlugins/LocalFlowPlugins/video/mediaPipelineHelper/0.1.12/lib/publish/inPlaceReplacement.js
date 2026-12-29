"use strict";

const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { IN_PLACE_REJECTION_ACTIONS } = require("../pipelineSettings");

const COPY_CHUNK_BYTES = 1024 * 1024;
const IGNORED_DIR_SYNC_CODES = new Set(["EINVAL", "EBADF", "EPERM", "EISDIR"]);
const UNSUPPORTED_LINK_CODES = new Set(["EPERM", "EXDEV", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EMLINK"]);
const IGNORED_SOURCE_UNLINK_CODES = new Set(["ENOENT", "EACCES"]);

// Size and mtime identify one generation of a library file: tiered storage may move the
// same file to a new inode and ctime.
function libraryFileIdentity(filePath) {
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    return `${stat.size}:${stat.mtimeNs}`;
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
    return null;
  }
}

function requireSameLibraryFile(filePath, identity) {
  if (typeof identity !== "string" || libraryFileIdentity(filePath) !== identity) {
    throw new Error("Library file changed during this job; current file kept. Rescan and requeue it");
  }
}

// The audio facts the audio node plans and rejects by. A shallow probe may not know a channel count.
function sameAudio(scanned, live) {
  const [before, now] = [scanned, live].map((streams) => streams.filter((stream) => stream.codec_type === "audio")
    .map((stream) => ({ language: String(stream.tags?.language ?? "und").toLowerCase(), channels: Number(stream.channels) || 0 })));
  return before.length === now.length && before.every(({ language, channels }, index) => language === now[index].language
    && (!channels || !now[index].channels || channels === now[index].channels));
}

// Binds an in-place job to the library file it starts with. The audio node plans from Tdarr's
// stored scan, so that scan must describe this very file; without one it probes the file itself.
// A working file from an earlier node has its own scan, which never described the library file.
// A pending `.partial.old` recovery is the file under its backup name; the audio node restores it.
async function bindLibraryFile(inputFileObj, originalPath, probe) {
  const file = [originalPath, `${originalPath}.partial.old`].find((candidate) => libraryFileIdentity(candidate) !== null);
  if (!file) return null;
  const identity = libraryFileIdentity(file);
  const scanned = inputFileObj.ffProbeData?.streams;
  if (inputFileObj._id === originalPath && Array.isArray(scanned)) {
    const live = await probe(file, inputFileObj);
    if (!sameAudio(scanned, live.ffProbeData.streams)) {
      throw new Error("Tdarr's stored scan no longer matches the library file; file kept. Rescan and requeue it");
    }
  }
  return identity;
}

function requireAbsent(filePath) {
  if (libraryFileIdentity(filePath) !== null) {
    throw new Error(`In-place replacement refuses to overwrite existing unrelated file: ${path.basename(filePath)}`);
  }
}

// Publishes under a new name without ever replacing a file that took the name meanwhile.
function publishNewName(tempPath, newPath) {
  try {
    fs.linkSync(tempPath, newPath);
  } catch (err) {
    if (err?.code !== "EEXIST" && !UNSUPPORTED_LINK_CODES.has(err?.code)) throw err;
    requireAbsent(newPath);
    fs.renameSync(tempPath, newPath);
  }
}

// Until the original is gone, any failure withdraws the published version again: a newer original
// stays, and a retry finds the library as it was.
function removeReplacedOriginal({ originalPath, identity, tempPath, newPath, published }) {
  try {
    fs.rmSync(tempPath, { force: true });
    syncDirectoryBestEffort(path.dirname(newPath));
    requireSameLibraryFile(originalPath, identity);
    fs.unlinkSync(originalPath);
  } catch (err) {
    if (libraryFileIdentity(originalPath) !== null && libraryFileIdentity(newPath) === published) fs.unlinkSync(newPath);
    throw err;
  }
}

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

async function copyStreamVerified(sourcePath, tempPath, sourceSize, mode) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let srcFh = null;
  let dstFh = null;
  let copiedBytes = 0;
  try {
    srcFh = await fs.promises.open(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    dstFh = await fs.promises.open(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      mode,
    );
    while (true) {
      const { bytesRead } = await srcFh.read(buffer, 0, COPY_CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await dstFh.write(buffer, offset, bytesRead - offset);
        offset += bytesWritten;
      }
      hash.update(buffer.subarray(0, bytesRead));
      copiedBytes += bytesRead;
    }
    const finalSourceStat = await srcFh.stat();
    if (finalSourceStat.size !== copiedBytes || copiedBytes !== sourceSize) {
      throw new Error(`In-place copy size mismatch (copied=${copiedBytes}, expected=${sourceSize})`);
    }
    await dstFh.sync();
    return { copiedBytes, digest: hash.digest("hex") };
  } finally {
    try {
      if (dstFh !== null) await dstFh.close();
    } finally {
      if (srcFh !== null) await srcFh.close();
    }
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

async function replaceFileInPlaceAtomic({ args, sourcePath, originalPath, identity }) {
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
  const renames = newPath !== originalPath;
  if (renames) requireAbsent(newPath);
  const tempPath = path.join(originalDir, `.${path.basename(newPath)}.opx-replace-${process.pid}-${randomUUID()}.tmp`);
  try {
    const mode = (originalStat.mode & 0o666) || 0o644;
    const { copiedBytes, digest } = await copyStreamVerified(sourcePath, tempPath, sourceStat.size, mode);
    if (fs.lstatSync(tempPath).size !== sourceStat.size || fs.lstatSync(sourcePath).size !== sourceStat.size) {
      throw new Error("In-place replacement verification failed before atomic rename");
    }
    requireSameLibraryFile(originalPath, identity);
    const published = libraryFileIdentity(tempPath);
    if (renames) {
      publishNewName(tempPath, newPath);
      removeReplacedOriginal({ originalPath, identity, tempPath, newPath, published });
    } else {
      fs.renameSync(tempPath, newPath);
      syncDirectoryBestEffort(originalDir);
    }
    try {
      fs.unlinkSync(sourcePath);
    } catch (err) {
      if (!err || !IGNORED_SOURCE_UNLINK_CODES.has(err.code)) throw err;
    }
    args.jobLog(`Atomically replaced in-place library file: ${path.basename(newPath)} (${copiedBytes} bytes, sha256=${digest.slice(0, 12)}).`);
    return { outputFileObj: { _id: newPath }, outputNumber: 1, variables: args.variables };
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
}

function handleInPlaceRejection({ args, originalPath, identity, rejection, action = "skip" }) {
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
  requireSameLibraryFile(originalPath, identity);
  fs.unlinkSync(originalPath);
  syncDirectoryBestEffort(path.dirname(originalPath));
  args.jobLog(`In-place library audio rejected (${reason}); deleted rejected file ${path.basename(originalPath)} and requested Tdarr removal.`);
  return {
    outputFileObj: { _id: originalPath },
    outputNumber: 2,
    variables: { ...args.variables, removeFromTdarr: true },
  };
}

module.exports = { bindLibraryFile, handleInPlaceRejection, libraryFileIdentity, replaceFileInPlaceAtomic };
