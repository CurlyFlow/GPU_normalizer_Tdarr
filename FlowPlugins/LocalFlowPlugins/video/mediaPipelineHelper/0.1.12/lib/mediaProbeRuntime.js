"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { ownProcessLifetime, limitRunningTime, missedInput, repeatMissed, withDiagnostic } = require("./ownedProcessLifetime");
const { mediaTools } = require("./media/evidence/mediaTools");
const { cleanLogText } = require("./common");

function probeFailure(message, code, mediaProbe, diagnostic) {
  return withDiagnostic(Object.assign(new Error(message), { code, mediaProbe }), diagnostic);
}

function privateDiagnostic(args, text) {
  for (const credential of [args.configVars?.config?.apiKey, args.inputs?.arr_api_key]) {
    if (typeof credential === "string" && credential.length >= 4) text = text.split(credential).join("[redacted]");
  }
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/\b[a-f0-9]{32,64}\b/gi, "[redacted-token]")
    .replace(/((?:api[_-]?key|token|password|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]");
}

// A missed open says nothing about the media: it repeats and never becomes "unreadable".
function readableInput(args) { return repeatMissed(() => readableInputOnce(args)); }

async function readableInputOnce(args) {
  const file = args.inputFileObj._id;
  const fields = ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"];
  const before = await fs.lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || await fs.realpath(file) !== file) {
    throw Error("FFmpeg readability requires a canonical single-link source");
  }
  const fileIdentity = fields.map(field => String(before[field]));
  return await new Promise((resolve, reject) => {
    const child = spawn(mediaTools(args).ffmpeg, ["-hide_banner", "-v", "error", "-nostdin", "-threads", "1",
      "-fflags", "+genpts", "-err_detect", "ignore_err", "-i", args.inputFileObj._id,
      "-map", "0:v:0?", "-map", "0:a:0?", "-t", "1", "-frames:v", "1", "-f", "null", "-"],
    { detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"] });
    const lifetime = ownProcessLifetime(child, { group: true });
    let diagnostic = "";
    let expired = false, failed = false, startFailed = false;
    const stop = () => { failed = true; lifetime.stop(); };
    const cancelLimit = limitRunningTime(60000, () => { expired = true; stop(); });
    child.stderr.on("data", data => { if (!failed) diagnostic = (diagnostic + data.toString()).slice(-16384); });
    child.stderr.on("error", stop);
    child.on("error", () => { startFailed = true; stop(); });
    child.on("close", async (code, signal) => {
      try { if ((await lifetime.closed).liveDescendant) failed = true; }
      catch { failed = true; }
      cancelLimit();
      if (startFailed) return reject(new Error("FFmpeg input reader could not start"));
      if (failed || expired || signal || code === null || (code !== 0 && missedInput(diagnostic))) {
        return reject(withDiagnostic(new Error("FFmpeg input readability was not established"), diagnostic));
      }
      try {
        const after = await fs.lstat(file, { bigint: true });
        if (fields.some((field, index) => String(after[field]) !== fileIdentity[index])) {
          throw Error("Input changed during the FFmpeg readability decision");
        }
        return resolve({ readable: code === 0, exitCode: code,
          diagnostic: privateDiagnostic(args, diagnostic), fileIdentity });
      } catch (error) { return reject(error); }
    });
  });
}

function probeDiagnostic(text) {
  if (/no start code is found/i.test(text)) return "start-code-missing";
  if (/moov atom not found/i.test(text)) return "moov-missing";
  if (/no such file or directory/i.test(text)) return "file-missing";
  if (/permission denied/i.test(text)) return "access-denied";
  if (/input\/output error/i.test(text)) return "io-error";
  if (/invalid data found/i.test(text)) return "invalid-data";
  return "unknown";
}

async function probeWorkingFile(file, previous, ffprobe = "ffprobe") {
  const metadata = await repeatMissed(() => new Promise((resolve, reject) => {
    const child = spawn(ffprobe, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file],
      { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const lifetime = ownProcessLifetime(child, { group: true });
    let output = "";
    let failed = false, startFailed = false;
    const stop = () => { failed = true; lifetime.stop(); };
    const cancelLimit = limitRunningTime(60000, stop);
    child.stdout.on("data", (data) => {
      if (failed) return;
      const text = data.toString();
      if (Buffer.byteLength(output) + Buffer.byteLength(text) > 4194304) { stop(); return; }
      output += text;
    });
    child.stdout.on("error", stop);
    // Preserve only a fixed diagnostic category on refusal, never paths or raw stderr.
    let diagnostic = "";
    child.stderr.on("data", data => {
      if (!failed) diagnostic = (diagnostic + data.toString()).slice(-16384);
    });
    child.stderr.on("error", stop);
    child.on("error", () => { startFailed = true; stop(); });
    child.on("close", async (code) => {
      try { if ((await lifetime.closed).liveDescendant) failed = true; }
      catch { failed = true; }
      cancelLimit();
      if (startFailed) return reject(new Error("Working media probe could not start"));
      if (failed || code !== 0) {
        const category = failed ? "probe-bound" : probeDiagnostic(diagnostic);
        return reject(probeFailure(
          `Media could not be read by FFprobe (${failed ? "deadline/output bound" : `exit ${code}, ${category}`}); original retained`,
          failed ? "MEDIA_PROBE_BOUND" : "MEDIA_PROBE_UNREADABLE",
          { status: failed ? "bounded-probe-incomplete" : "unreadable", exitCode: code, category }, diagnostic));
      }
      try { return resolve(JSON.parse(output)); }
      catch { return reject(new Error("Working media probe returned invalid metadata")); }
    });
  }));
  if (!Array.isArray(metadata.streams) || metadata.streams.length === 0) {
    throw probeFailure("FFprobe found no readable media streams; original retained",
      "MEDIA_PROBE_UNREADABLE", { status: "no-streams", metadata });
  }
  const stat = await fs.stat(file);
  return { ...previous, _id: file, file, container: path.extname(file).slice(1),
    file_size: stat.size / (1024 * 1024), ffProbeData: metadata,
    meta: { ...previous.meta, Directory: path.dirname(file) } };
}

const CLI_CAPTURE_CHARS = 16384;
const CLI_DIAGNOSTIC_LINES = 3;
const CLI_DIAGNOSTIC_CHARS = 300;

// Tdarr's CLI hands tool output only to config.jobLog. Keep a bounded tail for the
// failure message; forward to the job report only with logFullCliOutput.
function cliOutputCapture(args) {
  let text = "";
  return {
    jobLog(chunk) {
      if (args.logFullCliOutput) args.jobLog(chunk);
      text = `${text}\n${String(chunk).slice(-CLI_CAPTURE_CHARS)}`.slice(-CLI_CAPTURE_CHARS);
    },
    // The CLI result's own log is the fallback when nothing reached jobLog.
    raw: resultLog => text.trim() || (Array.isArray(resultLog) ? resultLog.slice(-64).join("").slice(-CLI_CAPTURE_CHARS) : ""),
    diagnostic(resultLog) {
      const lines = cleanLogText(privateDiagnostic(args, this.raw(resultLog)).replace(/\r/g, "\n")).split("\n")
        .map(line => line.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()).filter(Boolean);
      const tail = lines.slice(-CLI_DIAGNOSTIC_LINES).join(" | ");
      return tail.length > CLI_DIAGNOSTIC_CHARS ? `...${tail.slice(3 - CLI_DIAGNOSTIC_CHARS)}` : tail;
    },
  };
}

function requireCliSuccess(result, cancelled, label, output) {
  if (cancelled || result.cliExitCode === null) {
    const error = new Error("Media processing cancelled");
    error.code = "PIPELINE_CANCELLED";
    throw error;
  }
  if (result.cliExitCode !== 0) {
    const detail = [`exit ${result.cliExitCode}`, output?.diagnostic(result.errorLogFull)].filter(Boolean).join(": ");
    throw withDiagnostic(new Error(`${label} failed (${detail}); original package retained`), output?.raw(result.errorLogFull));
  }
}

module.exports = {
  cliOutputCapture,
  privateDiagnostic,
  probeFailure,
  probeWorkingFile,
  readableInput,
  requireCliSuccess,
};
