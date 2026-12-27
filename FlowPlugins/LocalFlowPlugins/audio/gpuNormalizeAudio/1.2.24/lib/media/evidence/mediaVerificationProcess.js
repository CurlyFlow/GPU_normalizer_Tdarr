"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ownProcessLifetime, limitRunningTime } = require("../../ownedProcessLifetime");
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_IDLE_PER_KEY = 4;
const persistentPools = new Map();
const trackedWorkers = new Set();
const persistentEvidenceCache = new Map();
let exitHookInstalled = false;
let shuttingDown = false;

function defaultFailure(_output, reason) {
  return Error(reason
    ? `Media verification incomplete (${reason}); original retained`
    : "Media verification incomplete; original retained");
}

function formatWorkerError(error) {
  return `${error?.name || "Error"}: ${String(error?.message || "unknown").replace(/[\r\n]+/g, " ").slice(0, 300)}`;
}

function envFingerprint() {
  const entries = Object.entries(process.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const payload = JSON.stringify([process.cwd(), ...entries]);
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function killWorkerGroup(entry) {
  if (!entry || entry.killed) return;
  entry.killed = true;
  try { entry.lifetime.stop(); } catch {}
  if (process.platform !== "win32" && entry.child.pid > 0) {
    try { process.kill(-entry.child.pid, "SIGKILL"); } catch {}
  }
  try { entry.child.kill("SIGKILL"); } catch {}
}

function killAllPersistentWorkers() {
  shuttingDown = true;
  for (const entry of trackedWorkers) killWorkerGroup(entry);
  trackedWorkers.clear();
  persistentPools.clear();
}

function installExitCleanup() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", killAllPersistentWorkers);
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => {
      killAllPersistentWorkers();
      process.kill(process.pid, sig);
    });
  }
}

function setWorkerRef(entry, refd) {
  for (const target of [entry.child, entry.child.stdin, entry.child.stdout, entry.child.stderr]) {
    if (!target) continue;
    try { if (refd) target.ref(); else target.unref(); } catch {}
  }
}

function removeFromIdle(entry) {
  const pool = persistentPools.get(entry.key);
  if (!pool) return;
  const idx = pool.indexOf(entry);
  if (idx >= 0) pool.splice(idx, 1);
  if (!pool.length) persistentPools.delete(entry.key);
}

function detachIdleListeners(entry) {
  if (!entry.idleHandlers) return;
  const { onClose, onError, onStderr, onStdout } = entry.idleHandlers;
  entry.child.removeListener("close", onClose);
  entry.child.removeListener("error", onError);
  entry.child.stderr.removeListener("data", onStderr);
  entry.child.stdout.removeListener("data", onStdout);
  entry.idleHandlers = null;
}

function retireWorker(entry) {
  detachIdleListeners(entry);
  removeFromIdle(entry);
  trackedWorkers.delete(entry);
  killWorkerGroup(entry);
  return entry.lifetime.closed.catch(() => {});
}

function parkWorker(entry) {
  if (shuttingDown || entry.killed || entry.child.exitCode !== null || entry.child.killed) {
    return retireWorker(entry);
  }
  let pool = persistentPools.get(entry.key);
  if (!pool) {
    pool = [];
    persistentPools.set(entry.key, pool);
  }
  if (pool.length >= MAX_IDLE_PER_KEY) {
    return retireWorker(entry);
  }
  const onClose = () => retireWorker(entry);
  const onError = () => retireWorker(entry);
  const onStderr = () => retireWorker(entry);
  const onStdout = () => retireWorker(entry);
  entry.idleHandlers = { onClose, onError, onStderr, onStdout };
  entry.child.once("close", onClose);
  entry.child.once("error", onError);
  entry.child.stderr.on("data", onStderr);
  entry.child.stdout.on("data", onStdout);
  pool.push(entry);
  setWorkerRef(entry, false);
  return Promise.resolve();
}

function acquirePersistentWorker(worker) {
  installExitCleanup();
  const key = `${path.resolve(worker)}\0${envFingerprint()}`;
  const pool = persistentPools.get(key);
  while (pool && pool.length) {
    const entry = pool.pop();
    if (!pool.length) persistentPools.delete(key);
    detachIdleListeners(entry);
    if (!entry.killed && entry.child.exitCode === null && !entry.child.killed && entry.child.stdin.writable) {
      setWorkerRef(entry, true);
      return entry;
    }
    retireWorker(entry);
  }
  const child = spawn(process.execPath, [worker, "--persistent"],
    { detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
  const lifetime = ownProcessLifetime(child, { group: true });
  const entry = { key, child, lifetime, killed: false, idleHandlers: null };
  trackedWorkers.add(entry);
  return entry;
}

function validateProcessOptions(request, timeoutMs, maxBytes, signal) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 14430000) throw Error("Invalid media verification deadline");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES) throw Error("Invalid media verification output bound");
  if (signal?.aborted) throw Error("Media verification cancelled");
  const input = JSON.stringify(request);
  if (!input || Buffer.byteLength(input) > MAX_BYTES) throw Error("Media verification request is oversized or empty");
  return input;
}

async function runPersistentVerificationProcess(worker, request, validate, {
  signal, onProgress = () => {}, timeoutMs = 14430000, maxBytes = MAX_BYTES,
  failure = defaultFailure,
  startError = "Media verification worker could not start",
  invalidError = "Media verification worker returned an invalid result",
} = {}) {
  const input = validateProcessOptions(request, timeoutMs, maxBytes, signal);
  const entry = acquirePersistentWorker(worker);
  const { child } = entry;
  return await new Promise((resolve, reject) => {
    let stdoutChunks = [], stdoutBytes = 0, stderrSample = "", failed = false, failReason = "", spawnFailed = false, settled = false;
    const stop = (reason = "stopped") => {
      if (!failReason && reason) failReason = reason;
      if (failed) return;
      failed = true;
      killWorkerGroup(entry);
    };
    const onAbort = () => stop("aborted");
    const cancelLimit = limitRunningTime(timeoutMs, () => stop("timeout"));
    const progress = setInterval(() => { try { onProgress(); } catch { stop("progress_error"); } }, 60000);
    const cleanup = () => {
      cancelLimit();
      clearInterval(progress);
      signal?.removeEventListener("abort", onAbort);
      child.stdout.removeListener("data", onStdout);
      child.stderr.removeListener("data", onStderr);
      child.stdin.removeListener("error", onStdinError);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
    };
    const failAndRetire = (detail, output = "") => {
      if (settled) return;
      settled = true;
      cleanup();
      retireWorker(entry).finally(() => reject(spawnFailed ? Error(startError) : failure(output, detail)));
    };
    const finishLine = (line, hasTrailing) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (hasTrailing) {
        retireWorker(entry).finally(() => reject(failure(line, "trailing_stdout")));
        return;
      }
      let parsed;
      try { parsed = JSON.parse(line); }
      catch (error) {
        retireWorker(entry).finally(() => reject(Error(`${invalidError} (${String(error?.message).slice(0, 300)})`)));
        return;
      }
      if (typeof parsed?.__workerError === "string" && parsed.__workerError) {
        retireWorker(entry).finally(() => reject(failure(line, parsed.__workerError)));
        return;
      }
      try { validate(parsed, request); }
      catch (error) {
        retireWorker(entry).finally(() => reject(Error(`${invalidError} (${String(error?.message).slice(0, 300)})`)));
        return;
      }
      parkWorker(entry);
      resolve(parsed);
    };
    const onStdout = (chunk) => {
      if (failed || settled) return;
      const nl = chunk.indexOf(0x0a);
      if (nl >= 0) {
        const piece = chunk.subarray(0, nl);
        stdoutBytes += piece.length;
        if (stdoutBytes > maxBytes) { stdoutChunks = []; stop("stdout_overflow"); return; }
        stdoutChunks.push(piece);
        finishLine(Buffer.concat(stdoutChunks).toString("utf8"), nl + 1 < chunk.length);
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) { stdoutChunks = []; stop("stdout_overflow"); return; }
      stdoutChunks.push(chunk);
    };
    const onStderr = (chunk) => {
      if (stderrSample.length < 300) stderrSample += chunk.toString("utf8").replace(/[\r\n]+/g, " ").slice(0, 300 - stderrSample.length);
      stop("stderr");
    };
    const onStdinError = () => stop("stdin_error");
    const onError = () => { spawnFailed = true; stop("start_error"); };
    const onClose = (code, closeSignal) => {
      if (settled) return;
      let detail = failReason;
      if (detail === "stderr" && stderrSample.trim()) detail = `stderr: ${stderrSample.trim()}`;
      if (!detail) detail = closeSignal ? `signal=${closeSignal}` : `exit_code=${code}`;
      failAndRetire(detail, Buffer.concat(stdoutChunks).toString("utf8"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) stop("aborted");
    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.stdin.on("error", onStdinError);
    child.on("error", onError);
    child.on("close", onClose);
    if (!failed) {
      try { child.stdin.write(`${input}\n`); } catch { stop("stdin_error"); }
    }
  });
}

// Media workers share one process-group, progress and cancellation owner.
async function runVerificationProcess(worker, request, validate, { signal, onProgress = () => {}, timeoutMs = 14430000 } = {}) {
  if (process.env.TDARR_TEST_REUSE_WORKERS === "1") {
    return await runPersistentVerificationProcess(worker, request, validate, { signal, onProgress, timeoutMs });
  }
  return await runOwnedJsonProcess(process.execPath, [worker, "--worker"], request, validate,
    { signal, onProgress, timeoutMs });
}

async function runOwnedJsonProcess(executable, argv, request, validate, {
  signal, onProgress = () => {}, timeoutMs = 14430000, maxBytes = MAX_BYTES,
  failure = defaultFailure,
  startError = "Media verification worker could not start",
  invalidError = "Media verification worker returned an invalid result",
} = {}) {
  const input = validateProcessOptions(request, timeoutMs, maxBytes, signal);
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, argv,
      { detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
    const lifetime = ownProcessLifetime(child, { group: true });
    let output = "", stderrSample = "", failed = false, failReason = "", spawnFailed = false;
    const stop = (reason = "stopped") => {
      if (!failReason && reason) failReason = reason;
      if (failed) return;
      failed = true;
      lifetime.stop();
    };
    const onAbort = () => stop("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) stop("aborted");
    const cancelLimit = limitRunningTime(timeoutMs, () => stop("timeout"));
    const progress = setInterval(() => { try { onProgress(); } catch { stop("progress_error"); } }, 60000);
    const cleanup = () => {
      cancelLimit(); clearInterval(progress);
      signal?.removeEventListener("abort", onAbort);
    };
    child.stdout.on("data", chunk => {
      if (failed) return;
      output += chunk.toString();
      if (Buffer.byteLength(output) > maxBytes) { output = ""; stop("stdout_overflow"); }
    });
    child.stderr.on("data", chunk => {
      if (stderrSample.length < 300) stderrSample += chunk.toString("utf8").replace(/[\r\n]+/g, " ").slice(0, 300 - stderrSample.length);
      stop("stderr");
    });
    child.stdin.on("error", () => stop("stdin_error"));
    child.on("error", () => { spawnFailed = true; stop("start_error"); });
    child.on("close", async (code, closeSignal) => {
      try {
        if ((await lifetime.closed).liveDescendant) { failed = true; failReason ||= "live_descendant"; }
      } catch { failed = true; failReason ||= "unsettled_descendant"; }
      cleanup();
      if (spawnFailed) return reject(Error(startError));
      if (failed || code !== 0) {
        let detail = failReason;
        if (detail === "stderr" && stderrSample.trim()) detail = `stderr: ${stderrSample.trim()}`;
        if (!detail) {
          try {
            const parsed = JSON.parse(output);
            if (typeof parsed?.__workerError === "string" && parsed.__workerError) detail = parsed.__workerError;
          } catch {}
        }
        if (!detail) detail = closeSignal ? `signal=${closeSignal}` : `exit_code=${code}`;
        return reject(failure(output, detail));
      }
      try {
        const value = JSON.parse(output);
        validate(value, request);
        return resolve(value);
      } catch (error) { return reject(Error(`${invalidError} (${String(error?.message).slice(0, 300)})`)); }
    });
    try { child.stdin.end(input); } catch { stop("stdin_error"); }
  });
}

function persistentModuleEvidence(moduleEvidence, file) {
  if (process.argv.length === 3 && process.argv[2] === "--persistent") {
    const cached = persistentEvidenceCache.get(file);
    if (cached) return { roots: [...cached.roots], modules: cached.modules.map(([k, v]) => [k, { ...v }]) };
    const value = moduleEvidence([file]);
    persistentEvidenceCache.set(file, value);
    return { roots: [...value.roots], modules: value.modules.map(([k, v]) => [k, { ...v }]) };
  }
  return moduleEvidence([file]);
}

function serveVerificationWorker(owner, verify) {
  if (require.main !== owner) return;
  process.umask(0o077);
  if (process.argv.length === 3 && process.argv[2] === "--persistent") {
    let buffer = "";
    let chain = Promise.resolve();
    const enqueue = (line) => {
      chain = chain.then(async () => {
        try {
          process.stdout.write(`${JSON.stringify(await verify(JSON.parse(line)))}\n`);
        } catch (error) {
          try {
            process.stdout.write(`${JSON.stringify({ __workerError: formatWorkerError(error) })}\n`);
          } catch {}
        }
      });
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (Buffer.byteLength(line) > MAX_BYTES) process.exit(1);
        if (line.length) enqueue(line);
      }
      if (Buffer.byteLength(buffer) > MAX_BYTES) process.exit(1);
    });
    process.stdin.on("end", () => {
      if (buffer.length) {
        enqueue(buffer);
        buffer = "";
      }
      chain.finally(() => process.exit(0));
    });
    return;
  }
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => {
    input += chunk;
    if (Buffer.byteLength(input) > MAX_BYTES) process.exit(1);
  });
  process.stdin.on("end", async () => {
    try {
      if (process.argv.length !== 3 || process.argv[2] !== "--worker") throw Error("Invalid media worker invocation");
      process.stdout.write(JSON.stringify(await verify(JSON.parse(input))));
    } catch (error) {
      try {
        process.stdout.write(JSON.stringify({ __workerError: formatWorkerError(error) }));
      } catch {}
      process.exitCode = 1;
    }
  });
}

module.exports = { runVerificationProcess, runOwnedJsonProcess, serveVerificationWorker, persistentModuleEvidence };
