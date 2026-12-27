"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { ownProcessLifetime, limitRunningTime, missedInput, repeatMissed, withDiagnostic } = require("./ownedProcessLifetime");
const { runTerminalWorker } = require("./pipelineTerminalWorker");
const { processingContext } = require("./pipelineDecisionAudit");
const { mediaTools } = require("./media/evidence/mediaTools");
const { verifyPreparationEvidence } = require("./pipeline/pipelinePreparationEvidence");
const { retainPreparationIntent } = require("./pipelinePreparationIntent");
const { verifyVideoInWorker } = require("./pipelineVideoWorker");
const { verifyMediaSanity } = require("./media/evidence/mediaSanityProbe");
const { verifyAudioHop, verifyFinish } = require("./pipelineFinish");
const { retainedReceipt } = require("./media/evidence/mediaEvidenceFiles");
const { inspectMedia } = require("./media/evidence/mediaSourceProbe");
const { LEGACY_SUBTITLE_CHARENC, isInvalidSubtitleUtf8 } = require("./media/evidence/mediaSubtitleEvidence");
const { cleanLogText } = require("./common");
const {
  buildMp4LeadingChapterMetadata,
  ensureMp4Av1DoviBoxes,
  wireMp4ChapterMetadataInput,
} = require("./media/container/mediaIsoCarriers");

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

function extraOutputPaths(extraOutputs, protectedPaths) {
  const seen = new Set();
  const targets = [];
  for (let index = 0; index < extraOutputs.length; index += 1) {
    const token = extraOutputs[index];
    if (typeof token !== "string") continue;
    if (token.startsWith("-")) {
      index += 1;
      continue;
    }
    const resolved = path.resolve(token);
    if (protectedPaths.has(resolved) || seen.has(resolved)) continue;
    seen.add(resolved);
    targets.push(token);
  }
  return targets;
}

function createMediaRuntime(pluginRoot, tools = mediaTools({})) {
  const helpers = path.resolve(pluginRoot, "../../../../FlowHelpers/1.0.0");
  const { CLI } = require(path.join(helpers, "cliUtils"));
  const { getPluginWorkDir } = require(path.join(helpers, "fileUtils"));
  const { getEncoder } = require(path.join(helpers, "hardwareUtils"));
  const runFfmpeg = async (args, label, ffmpeg, output, spawnArgs, extraTargets = []) => {
    const ownedExtras = [];
    for (const target of extraTargets) {
      try { await fs.lstat(target); }
      catch (error) {
        if (error.code === "ENOENT") ownedExtras.push(target);
        else throw error;
      }
    }
    return await repeatMissed(async () => {
      await fs.rm(output, { force: true });
      const cliOutput = cliOutputCapture(args);
      const cli = new CLI({ cli: ffmpeg, spawnArgs, spawnOpts: {},
        jobLog: cliOutput.jobLog, outputFilePath: output,
        inputFileObj: args.inputFileObj, logFullCliOutput: args.logFullCliOutput,
        updateWorker: args.updateWorker, args });
      try {
        const result = await cli.runCli();
        requireCliSuccess(result, cli.cancelled, label, cliOutput);
        return cliOutput.raw(result.errorLogFull);
      } catch (error) {
        for (const target of ownedExtras) await fs.rm(target, { force: true });
        throw error;
      }
    });
  };
  return {
    probe: (file, previous) => probeWorkingFile(file, previous, tools.ffprobe),
    readableInput,
    verifyAudioHop: (args, settings) => verifyAudioHop(args, settings, getPluginWorkDir(args), tools),
    verifyFinish: (args, settings) => verifyFinish(args, settings, getPluginWorkDir(args), tools),
    async verifyPreparation(args, settings) {
      try {
        const directory = getPluginWorkDir(args);
        const proof = await verifyPreparationEvidence(args, directory);
        await retainPreparationIntent(args, settings, directory);
        return proof;
      } catch (error) {
        error.code = "MEDIA_PREPARATION_HELD";
        error.preserveMediaEvidence = true;
        throw error;
      }
    },
    async verifyVideo(args, output, settings, sidecars, encoder) {
      try {
        // Reject obviously broken muxes before the expensive stage comparison.
        verifyMediaSanity({ file: output._id, referenceFile: args.inputFileObj._id,
          ffprobePath: tools.ffprobe, requireMp4: true });
        const receipt = await verifyVideoInWorker({ sourceFile: args.inputFileObj._id, candidateFile: output._id,
          directory: getPluginWorkDir(args), settings: { videoPreset: settings.videoPreset, videoQuality: settings.videoQuality },
          sidecars, encoder: encoder ? { encoder: encoder.encoder, outputArgs: encoder.outputArgs || [] } : null,
          ffmpegPath: tools.ffmpeg, ffprobePath: tools.ffprobe },
        { onProgress: () => args.jobLog("Final video verification is still running; original remains unchanged.") });
        args.variables.mediaPipelineVideo = [...(args.variables.mediaPipelineVideo || []), receipt];
        if (receipt.status !== "pass") throw Error(`Video stage held: ${receipt.errors.slice(0, 3).join("; ")}`);
        return receipt.output.file === output._id ? output : await probeWorkingFile(receipt.output.file, output, tools.ffprobe);
      } catch (error) {
        error.code = "MEDIA_VIDEO_HELD";
        error.preserveMediaEvidence = true;
        throw error;
      }
    },
    async auditRecovery(args, evidence, repaired) {
      const result = await runTerminalWorker(args, {
        fileObjects: { inputFileObj: repaired, originalLibraryFile: args.originalLibraryFile },
        stagingRoot: args.librarySettings.folder, completedRoot: args.inputs.outputDirectory,
        stateRoot: args.inputs.namingStateDirectory, workRoot: getPluginWorkDir(args), inputRecovery: evidence,
      }, "repairAudit");
      if (result.audited !== true) throw Error("Input repair audit was not retained");
      args.variables = { ...args.variables, gpuNormalizeAudioInputRecovery: result };
    },
    async encoder(args) {
      const value = await getEncoder({ targetCodec: "hevc", hardwareEncoding: true, hardwareType: "nvenc", args });
      if (value.encoder !== "hevc_nvenc" || value.isGpu !== true) {
        throw new Error("Configured NVENC video encoder is unavailable");
      }
      return value;
    },
    async extractSubtitle(args, stream, target) {
      const temporary = path.join(path.dirname(target), `.subtitle-${randomUUID()}.srt`);
      const ffmpeg = mediaTools(args).ffmpeg;
      const run = (inputPrefix = []) => runFfmpeg(args, "Subtitle extraction", ffmpeg, temporary,
        ["-nostdin", "-n", "-copyts", ...inputPrefix, "-i", args.inputFileObj._id, "-map", stream, "-c:s", "srt", temporary]);
      const retryCp1252 = async () => {
        const stderr = await run(["-sub_charenc:s", LEGACY_SUBTITLE_CHARENC]);
        if (isInvalidSubtitleUtf8(stderr)) {
          throw withDiagnostic(new Error("Subtitle extraction failed (invalid UTF-8 after CP1252 fallback); original package retained"), stderr);
        }
      };
      try {
        let needsCp1252 = false;
        try {
          needsCp1252 = isInvalidSubtitleUtf8(await run());
        } catch (error) {
          if (error.code === "PIPELINE_CANCELLED" || !isInvalidSubtitleUtf8(`${error.diagnostic || ""}\n${error.message || ""}`)) {
            throw error;
          }
          needsCp1252 = true;
        }
        if (needsCp1252) await retryCp1252();
        await fs.link(temporary, target);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    },
    async execute(args, { label, container, inputs, outputs, carrierSource, extraOutputs = [] }) {
      const directory = path.join(getPluginWorkDir(args), `media-${randomUUID()}`);
      await fs.mkdir(directory, { recursive: true });
      const original = args.originalLibraryFile._id;
      const output = path.join(directory, `${path.basename(original, path.extname(original))}.${container}`);
      const activeTools = mediaTools(args);
      let execInputs = inputs, execOutputs = outputs, sourceMedia = null, chapterMetaPath = null;
      // Only admitted preparation/video inputs can supply carriers. Input
      // repair must reach stream copy even when the source probe failed.
      if (container === "mp4" && carrierSource) {
        sourceMedia = inspectMedia(carrierSource, activeTools.ffprobe);
        const chapterMeta = buildMp4LeadingChapterMetadata(sourceMedia);
        if (chapterMeta) {
          chapterMetaPath = path.join(directory, `.chapters-${randomUUID()}.ffmeta`);
          await fs.writeFile(chapterMetaPath, chapterMeta, { mode: 0o600 });
          ({ inputs: execInputs, outputs: execOutputs } = wireMp4ChapterMetadataInput(inputs, outputs, chapterMetaPath));
        }
      }
      try {
        const spawnArgs = ["-nostdin", "-n", ...execInputs, ...execOutputs, output, ...extraOutputs];
        const protectedPaths = new Set();
        for (const candidate of [args.inputFileObj?._id, args.originalLibraryFile?._id, carrierSource, chapterMetaPath, output]) {
          if (typeof candidate === "string" && candidate) protectedPaths.add(path.resolve(candidate));
        }
        for (let index = 0; index < execInputs.length - 1; index += 1) {
          if (execInputs[index] === "-i" && typeof execInputs[index + 1] === "string") {
            protectedPaths.add(path.resolve(execInputs[index + 1]));
          }
        }
        const extraTargets = extraOutputPaths(extraOutputs, protectedPaths);
        args.jobLog(label);
        await runFfmpeg(args, label, activeTools.ffmpeg, output, spawnArgs, extraTargets);
        if (sourceMedia) ensureMp4Av1DoviBoxes(sourceMedia.streams, output);
      } finally {
        if (chapterMetaPath) await fs.rm(chapterMetaPath, { force: true });
      }
      args.logOutcome("tSuc");
      return await probeWorkingFile(output, args.inputFileObj, activeTools.ffprobe);
    },
    async replace(args) {
      try {
        const result = await runTerminalWorker(args, {
          fileObjects: { inputFileObj: args.inputFileObj, originalLibraryFile: args.originalLibraryFile },
          stagingRoot: args.librarySettings.folder, completedRoot: args.inputs.outputDirectory,
          stateRoot: args.inputs.namingStateDirectory, ...tools,
          integrity: retainedReceipt(args.variables.mediaPipelineIntegrity), retainOriginal: true,
          processingAudit: processingContext(args),
        }, "replacement");
        if (!result.replacement || typeof result.output !== "string") throw Error("Invalid retained replacement result");
        args.variables.mediaPipelineReplacement = result.replacement;
        return await probeWorkingFile(result.output, args.inputFileObj, tools.ffprobe);
      } catch (error) {
        error.code = "MEDIA_REPLACEMENT_HELD";
        error.preserveMediaEvidence = true;
        throw error;
      }
    },
  };
}

module.exports = { createMediaRuntime, probeWorkingFile, readableInput };
