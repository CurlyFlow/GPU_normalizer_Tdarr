"use strict";

const fs = require("node:fs");
const active = new Set();
const stopOnExit = () => { for (const kill of active) kill(); };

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
        const deadline = Date.now() + 5000;
        while (liveProcessGroup(child.pid)) {
          if (Date.now() >= deadline) throw Error("Owned process group did not settle");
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

module.exports = { ownProcessLifetime };
