"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { repeatMissed, withDiagnostic } = require("./ownedProcessLifetime");
const { runTerminalWorker } = require("./publish/pipelineTerminalWorker");
const { processingContext } = require("./publish/pipelineDecisionAudit");
const { mediaTools } = require("./media/evidence/mediaTools");
const { verifyPreparationEvidence } = require("./pipeline/pipelinePreparationEvidence");
const { retainPreparationIntent } = require("./prepare/pipelinePreparationIntent");
const { verifyVideoInWorker } = require("./video/pipelineVideoWorker");
const { verifyMediaSanity } = require("./media/evidence/mediaSanityProbe");
const { verifyAudioHop, verifyFinish } = require("./finish/pipelineFinish");
const { retainedReceipt } = require("./media/evidence/mediaEvidenceFiles");
const { inspectMedia } = require("./media/evidence/mediaSourceProbe");
const { LEGACY_SUBTITLE_CHARENC, isInvalidSubtitleUtf8 } = require("./media/evidence/mediaSubtitleEvidence");
const {
  buildMp4LeadingChapterMetadata,
  ensureMp4Av1DoviBoxes,
  wireMp4ChapterMetadataInput,
} = require("./media/container/mediaIsoCarriers");
const {
  cliOutputCapture,
  probeWorkingFile,
  readableInput,
  requireCliSuccess,
} = require("./mediaProbeRuntime");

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
    async execute(args, { label, container, inputs, outputs, carrierSource, inputShift = null, extraOutputs = [] }) {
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
        const chapterMeta = buildMp4LeadingChapterMetadata(sourceMedia, { inputShift });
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
