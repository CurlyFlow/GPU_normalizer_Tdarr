"use strict";

const fs = require("node:fs");
const active = new Set();
const stopOnExit = () => { for (const kill of active) kill(); };

// A limit on running time. Tdarr may be paused for hours with every process frozen,
// while the clock goes on; counted ticks stand still with the work they bound.
function limitRunningTime(limitMs, expire) {
  const tickMs = Math.min(1000, limitMs);
  let left = Math.ceil(limitMs / tickMs);
  const timer = setInterval(() => {
    if (--left > 0) return;
    clearInterval(timer);
    expire();
  }, tickMs);
  return () => clearInterval(timer);
}

// A tool that only reads runs again for two reasons outside the media:
// - spawnSync knows only clock time, so every pause of Tdarr costs one repeat;
// - the cache moves files, and at that instant opening the path finds nothing.
// A real hang and a file that is really gone still fail.
const READ_RUNS = 5;
const MISSED_INPUT = /: (?:No such file or directory|Stale file handle)\s*$/m;
const MOVED_DELAY_MS = 20;

function missedInput(text) { return MISSED_INPUT.test(String(text || "")); }

function repeatRead(run) {
  for (let attempt = 1; ; attempt += 1) {
    const result = run();
    const missed = result.status !== 0 && missedInput(result.stderr);
    if (attempt === READ_RUNS || (!missed && result.error?.code !== "ETIMEDOUT")) return result;
    if (missed) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, MOVED_DELAY_MS);
  }
}

// A tool's raw words decide a repeat only; they stay out of logs and serialized errors.
function withDiagnostic(error, value = "") {
  return Object.defineProperty(error, "diagnostic", { value, configurable: true });
}

// The same for asynchronous tools: `missed` reads the tool's own words from a result or an error.
async function repeatMissed(run, missed = () => false) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await run();
      if (attempt === READ_RUNS || !missed(result)) return result;
    } catch (error) {
      if (attempt === READ_RUNS || !missedInput(error.diagnostic || error.message)) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, MOVED_DELAY_MS));
  }
}

function liveProcessGroup(pid) {
  try { process.kill(-pid, 0); }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
  if (process.platform !== "linux") return true;
  const entries = fs.readdirSync("/proc");
  if (entries.length > 131072) throw Error("Owned process inventory exceeds its bound");
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let text;
    try { text = fs.readFileSync(`/proc/${entry}/stat`, "utf8"); }
    catch (error) { if (error.code === "ENOENT" || error.code === "ESRCH") continue; throw error; }
    if (text.length > 4096 || text.lastIndexOf(") ") < 0) throw Error("Invalid owned process evidence");
    const fields = text.slice(text.lastIndexOf(") ") + 2).split(" ");
    if (fields[2] === String(pid) && !["Z", "X"].includes(fields[0])) return true;
  }
  return false;
}

// A signal requests termination. Only close plus group quiescence settles ownership.
function ownProcessLifetime(child, { group = false } = {}) {
  let escalation = null, closing = false, stopped = false;
  const kill = (signal = "SIGKILL") => {
    try {
      if (group && process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error.code !== "ESRCH") { try { child.kill(signal); } catch {} }
    }
  };
  const stop = () => {
    if (closing || stopped) return;
    stopped = true;
    kill("SIGTERM");
    escalation = setTimeout(kill, 5000);
  };
  if (active.size === 0) process.once("exit", stopOnExit);
  active.add(kill);
  const closed = new Promise((resolve, reject) => child.once("close", async () => {
    closing = true;
    clearTimeout(escalation);
    try {
      const inspectGroup = group && process.platform !== "win32" && child.pid;
      const liveDescendant = Boolean(inspectGroup && liveProcessGroup(child.pid));
      if (liveDescendant) {
        kill();
        for (let rounds = 200; liveProcessGroup(child.pid); rounds -= 1) {
          if (rounds === 0) throw Error("Owned process group did not settle");
          await new Promise(done => setTimeout(done, 25));
        }
      }
      resolve({ liveDescendant });
    } catch (error) { kill(); reject(error); }
    finally {
      active.delete(kill);
      if (active.size === 0) process.removeListener("exit", stopOnExit);
    }
  }));
  return { stop, kill, closed };
}

module.exports = { ownProcessLifetime, limitRunningTime, missedInput, repeatMissed, repeatRead, withDiagnostic };
