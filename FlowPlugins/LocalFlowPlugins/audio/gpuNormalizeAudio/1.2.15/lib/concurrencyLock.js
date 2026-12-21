"use strict";

const fs = require("fs");
const path = require("path");
const { intNum } = require("./common");
const { admitCacheSpace, tryKernelLock } = require("./cacheSpace");
const { sleep } = require("./shell");
const { inputDefaults } = require("./audio/audioInputDefaults");

function tryAcquireSlot(args, base, slot, maxConcurrent, resource) {
  const file = `${base}.slot${slot}.flock`;
  const descriptor = tryKernelLock(file);
  if (descriptor === null) return null;
  try {
    fs.ftruncateSync(descriptor, 0);
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, slot, maxConcurrent, acquiredAt: new Date().toISOString() }) + "\n");
  } catch (err) {
    fs.closeSync(descriptor);
    throw err;
  }
  try {
    args.jobLog(`Acquired ${resource} slot ${slot}/${maxConcurrent}`);
  } catch (err) {
    fs.closeSync(descriptor);
    throw err;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fs.closeSync(descriptor);
    // Never unlink a lock inode: another process may already be waiting on it.
    args.jobLog(`Released ${resource} slot ${slot}/${maxConcurrent}`);
  };
}

async function acquireConcurrencyLock(args, lockFileInput, maxConcurrentInput, resource = "GPU normalize") {
  const parsed = intNum(maxConcurrentInput, 1);
  const maxConcurrent = parsed < 0 ? 1 : Math.min(parsed, 32);
  if (maxConcurrent === 0) {
    args.jobLog(`${resource} guarded lock disabled: max_concurrent=0`);
    return () => {};
  }
  const base = String(lockFileInput || "/tmp/opx_tdarr_gpu_normalize.lock").trim() || "/tmp/opx_tdarr_gpu_normalize.lock";
  if (!path.isAbsolute(base) || fs.realpathSync(path.dirname(base)) !== path.dirname(base)) {
    throw new Error("GPU normalize lock base must use a canonical absolute parent directory");
  }
  const waitStartedAt = Date.now();
  let lastBusyLogAt = 0;
  while (true) {
    // Previous public versions use directory leases. Never infer their death
    // from timestamps or /proc access failures, or run mixed lease protocols.
    for (let slot = 1; slot <= 32; slot += 1) {
      try {
        fs.lstatSync(`${base}.slot${slot}.lockdir`);
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
      throw new Error("Legacy GPU normalize slot exists; drain old-version workers and verify slot ownership before migrating");
    }
    for (let slot = 1; slot <= maxConcurrent; slot += 1) {
      const release = tryAcquireSlot(args, base, slot, maxConcurrent, resource);
      if (release) return release;
    }
    const now = Date.now();
    if (lastBusyLogAt === 0 || now - lastBusyLogAt >= 60000) {
      args.jobLog(`All ${maxConcurrent} ${resource} slots busy; checking every 10s (waited ${Math.round((now - waitStartedAt) / 1000)}s)`);
      lastBusyLogAt = now;
    }
    await sleep(10000);
  }
}

async function runResourceTask(args, resource, task, { cacheCopies = 1 } = {}) {
  if (!["cpu", "gpu", "nvenc"].includes(resource)) throw new Error("Unknown processing resource");
  // Cache space is admitted once per job, before any processing slot is held.
  await admitCacheSpace(args, cacheCopies);
  const cpu = resource === "cpu";
  const nvenc = resource === "nvenc";
  const base = cpu
    ? (args.inputs.cpuLockFile || "/tmp/opx_tdarr_cpu_processing.lock")
    : (nvenc
      ? (args.inputs.nvencLockFile || (args.inputs.lockFile ? `${args.inputs.lockFile}.nvenc` : "/tmp/opx_tdarr_nvenc_video.lock"))
      : args.inputs.lockFile);
  const limit = cpu ? (args.inputs.maxConcurrentCpuJobs ?? inputDefaults.maxConcurrentCpuJobs)
    : (args.inputs.maxConcurrentJobs ?? inputDefaults.maxConcurrentJobs);
  const label = cpu ? "CPU processing" : (nvenc ? "NVENC video" : "GPU normalize");
  const release = await acquireConcurrencyLock(args, base, limit, label);
  try { return await task(); } finally { release(); }
}

module.exports = { acquireConcurrencyLock, runResourceTask };
