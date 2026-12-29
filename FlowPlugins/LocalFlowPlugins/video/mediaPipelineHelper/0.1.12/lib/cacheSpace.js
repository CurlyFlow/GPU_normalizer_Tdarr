"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { runtimeBin } = require("./pluginPaths");
const { sleep } = require("./shell");

const MARGIN_BYTES = 512 * 1024 ** 2;
// Job work root -> descriptor. The kernel lock lives until this worker exits.
const admitted = new Map();

// Returns an open locked descriptor, or null while another process holds the lock.
function tryKernelLock(file) {
  const descriptor = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  let locked = false;
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("GPU normalize lock must be a regular non-linked file");
    // flock belongs to the shared open-file description. The helper exits, but
    // this process's descriptor keeps the kernel lock until close or process exit.
    // The helper never waits for the lock, so it carries no stopwatch: on a loaded
    // host a slow interpreter start is not a failed job.
    const result = spawnSync(String(process.env.PYTHON || "python3"), [
      runtimeBin("gpu_job_lock.py"),
    ], { stdio: ["ignore", "ignore", "pipe", descriptor], maxBuffer: 4096 });
    if (result.error || result.signal) throw new Error("GPU normalize kernel lock helper failed");
    if (result.status === 75) return null;
    if (result.status !== 0) throw new Error("GPU normalize kernel lock is unavailable");
    const current = fs.lstatSync(file);
    if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error("GPU normalize lock path changed during acquisition");
    locked = true;
    return descriptor;
  } finally {
    if (!locked) fs.closeSync(descriptor);
  }
}

function treeBytes(root) {
  let total = 0;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (err) { if (err.code === "ENOENT") continue; throw err; }
    for (const entry of entries) {
      const item = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(item);
      else if (entry.isFile()) {
        try { total += fs.lstatSync(item).size; } catch (err) { if (err.code !== "ENOENT") throw err; }
      }
    }
  }
  return total;
}

// Space other live jobs were promised but have not written yet. A reservation is
// live while its worker holds the kernel lock and Tdarr still keeps its work root.
function outstandingReservations(ledger, own) {
  let jobs = 0, bytes = 0;
  for (const name of fs.readdirSync(ledger)) {
    const file = path.join(ledger, name);
    if (!name.endsWith(".json") || file === own) continue;
    const descriptor = tryKernelLock(file);
    if (descriptor !== null) {
      fs.rmSync(file, { force: true });
      fs.closeSync(descriptor);
      continue;
    }
    let record;
    try { record = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
    if (!Number.isFinite(record.bytes) || typeof record.workRoot !== "string" || !fs.existsSync(record.workRoot)) continue;
    jobs += 1;
    bytes += Math.max(0, record.bytes - treeBytes(record.workRoot));
  }
  return { jobs, bytes };
}

function reserve(args, context, free, others) {
  const { own, jobRoot, need } = context;
  const adopted = fs.existsSync(own);
  const descriptor = tryKernelLock(own);
  if (descriptor === null) return true; // Another process of this job holds the reservation.
  if (!adopted) {
    fs.ftruncateSync(descriptor, 0);
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, workRoot: jobRoot, bytes: need, reservedAt: new Date().toISOString() }) + "\n");
  }
  admitted.set(jobRoot, descriptor);
  const gb = value => (value / 1024 ** 3).toFixed(1);
  args.jobLog(adopted ? `Cache space reservation resumed for ${path.basename(jobRoot)}`
    : `Reserved ${gb(need)} GiB cache space (${gb(free)} GiB free, ${gb(others.bytes)} GiB promised to ${others.jobs} other jobs)`
      + (need > free - others.bytes ? "; larger than the free cache, running alone" : ""));
  return true;
}

// Admit a job only when the cache can hold its copies next to what running jobs
// were promised. The job waits instead of failing on a full cache; a job larger
// than the whole free cache runs alone. `copies` = full-size media files the job
// keeps in the cache at once.
function freeBytes(root) {
  const stat = fs.statfsSync(root);
  return Number(stat.bavail) * Number(stat.bsize);
}

function cacheSpaceLedger(cacheRoot) {
  const digest = crypto.createHash("sha256").update(path.resolve(cacheRoot)).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), "opx-cache-space", digest);
}

async function admitCacheSpace(args, copies = 1, { free: readFree = freeBytes, wait = sleep } = {}) {
  const jobRoot = args.workDir, source = args.originalLibraryFile && args.originalLibraryFile._id;
  if (typeof jobRoot !== "string" || !path.isAbsolute(jobRoot) || typeof source !== "string"
      || typeof fs.statfsSync !== "function" || admitted.has(jobRoot)) return;
  let sourceBytes;
  try { sourceBytes = fs.statSync(source).size; } catch { return; }
  const cacheRoot = path.dirname(jobRoot);
  if (!fs.existsSync(cacheRoot)) return;
  const ledger = cacheSpaceLedger(cacheRoot);
  fs.mkdirSync(ledger, { recursive: true, mode: 0o700 });
  const context = { own: path.join(ledger, `${path.basename(jobRoot)}.json`), jobRoot, need: copies * sourceBytes + MARGIN_BYTES };
  const waitStartedAt = Date.now();
  let lastWaitLogAt = 0;
  while (true) {
    const mutex = tryKernelLock(path.join(ledger, "admission.flock"));
    if (mutex !== null) {
      try {
        const others = outstandingReservations(ledger, context.own);
        const free = readFree(cacheRoot);
        if (fs.existsSync(context.own) || others.jobs === 0 || context.need <= free - others.bytes) {
          if (reserve(args, context, free, others)) return;
        }
      } finally {
        fs.closeSync(mutex);
      }
    }
    const now = Date.now();
    if (lastWaitLogAt === 0 || now - lastWaitLogAt >= 60000) {
      args.jobLog(`Waiting for ${(context.need / 1024 ** 3).toFixed(1)} GiB cache space; checking every 10s (waited ${Math.round((now - waitStartedAt) / 1000)}s)`);
      lastWaitLogAt = now;
    }
    await wait(10000);
  }
}

module.exports = { admitCacheSpace, cacheSpaceLedger, tryKernelLock };
