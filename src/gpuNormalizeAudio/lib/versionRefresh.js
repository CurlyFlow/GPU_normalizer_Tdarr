"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { logProfileStage, q } = require("./common");
const { renderShellCommand } = require("./commandRenderer");
const { runResourceTask } = require("./concurrencyLock");
const { isRegeneratedChapterCarrier } = require("./audio/audioChannelHelpers");
const { isOutOfDurationMp4Chapter } = require("./media/container/mediaIsoCarriers");
const { mediaTools } = require("./media/evidence/mediaTools");
const { inspectMedia } = require("./media/evidence/mediaSourceProbe");
const { isMovieContainer } = require("./output/movieClockMath");
const {
  installedNormalizerVersion,
  pushChapterCarrierExclusions,
  pushMp4CleanSubtitleArgs,
  pushMp4MetadataTagsArgs,
  pushPreservedVideoTimescaleArgs,
} = require("./output/containerPromotionPolicy");

const PCE_REPAIR_LAYOUTS = new Map([
  [5, "5.0"],
  [6, "5.1"],
]);

function escapeFfmetadata(value) {
  return String(value ?? "").replace(/([=;#\\\n\r])/g, "\\$1");
}

function isAlreadyNormalized96kMp4(streams, container) {
  if (!isMovieContainer(container)) return false;
  const audioStreams = (Array.isArray(streams) ? streams : []).filter((stream) => stream && stream.codec_type === "audio");
  if (audioStreams.length === 0) return false;
  return audioStreams.every((stream) => {
    const codec = String(stream.codec_name || stream.codec || "").trim().toLowerCase();
    const rate = Number.parseInt(String(stream.sample_rate), 10);
    return codec === "aac" && rate === 96000;
  });
}

function findAacPceLayoutFixes(streams) {
  const audioStreams = (Array.isArray(streams) ? streams : []).filter((stream) => stream && stream.codec_type === "audio");
  const fixes = [];
  audioStreams.forEach((stream, audioIdx) => {
    const codec = String(stream.codec_name || stream.codec || "").trim().toLowerCase();
    if (codec !== "aac") return;
    const channels = Number.parseInt(String(stream.channels), 10);
    const targetLayout = PCE_REPAIR_LAYOUTS.get(channels);
    if (!targetLayout) return;
    const layout = String(stream.channel_layout || "").trim().toLowerCase();
    if (layout && layout !== "unknown") return;
    const sampleRate = Number.parseInt(String(stream.sample_rate), 10);
    fixes.push({
      audioIdx,
      streamIndex: stream.index,
      channels,
      targetLayout,
      sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 0,
      reason: "aac-pce-channel-layout",
    });
  });
  return fixes;
}

function findOutOfDurationChapterFixes(probeData) {
  const chapters = probeData?.chapters;
  if (!Array.isArray(chapters) || chapters.length === 0) return null;
  const playable = chapters.filter((chapter) => !isOutOfDurationMp4Chapter(chapter, probeData));
  const droppedCount = chapters.length - playable.length;
  if (droppedCount <= 0) return null;
  return {
    droppedCount,
    playableCount: playable.length,
    playableChapters: playable,
    reason: "out-of-duration-chapters",
  };
}

function buildCleanChapterMetadata(playableChapters) {
  const lines = [";FFMETADATA1"];
  for (const chapter of playableChapters || []) {
    const title = Object.entries(chapter.tags || {}).find(([key]) => key.toLowerCase() === "title")?.[1] ?? "";
    lines.push(
      "[CHAPTER]",
      `TIMEBASE=${chapter.time_base || "1/1000"}`,
      `START=${chapter.start}`,
      `END=${chapter.end}`,
      `title=${escapeFfmetadata(title)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function detectTargetedRefresh({ probeData = null, streams, container = "", existingTag, currentVersion, wrapped = false }) {
  const existing = String(existingTag || "").trim();
  const current = String(currentVersion || "").trim();
  if (!current || current === "dev") return null;
  if (existing && existing === current) {
    return {
      action: "skip",
      reason: "current-version",
      fromVersion: existing,
      toVersion: current,
      fixes: [],
      chapterFix: null,
    };
  }
  if (wrapped) return null;
  const normalizedPreTag = !existing && isAlreadyNormalized96kMp4(streams, container);
  if (!existing && !normalizedPreTag) return null;
  const fromVersion = existing || "pre-tag-96k";
  const fixes = findAacPceLayoutFixes(streams);
  const chapterFix = findOutOfDurationChapterFixes(probeData);
  if (fixes.length === 0 && !chapterFix) {
    return {
      action: "skip",
      reason: "no-refresh-needed",
      fromVersion,
      toVersion: current,
      fixes: [],
      chapterFix: null,
    };
  }
  return {
    action: "refresh",
    reason: "version-targeted-refresh",
    fromVersion,
    toVersion: current,
    fixes,
    chapterFix,
  };
}

function buildTargetedRefreshCommand({
  ffmpegPath,
  inputFile,
  inputStreams,
  container,
  fixes,
  chapterMetaPath = null,
  audioBitrate,
  tmpOutputFilePath,
  targetVersion = "",
}) {
  const ffArgs = [
    String(ffmpegPath),
    "-hide_banner", "-loglevel", "error", "-nostats", "-nostdin", "-y",
    "-i", String(inputFile),
  ];
  if (chapterMetaPath) {
    ffArgs.push("-f", "ffmetadata", "-i", String(chapterMetaPath));
  }
  ffArgs.push(
    "-map", "0", "-map_metadata", "0", "-map_chapters", chapterMetaPath ? "1" : "0",
    "-c", "copy",
  );
  pushChapterCarrierExclusions(ffArgs, container, inputStreams);
  pushMp4CleanSubtitleArgs(ffArgs, container, inputStreams);
  for (const fix of fixes) {
    ffArgs.push(`-filter:a:${fix.audioIdx}`, `channelmap=channel_layout=${fix.targetLayout}`);
    ffArgs.push(`-c:a:${fix.audioIdx}`, "aac", `-b:a:${fix.audioIdx}`, String(audioBitrate));
    if (fix.sampleRate > 0) ffArgs.push(`-ar:a:${fix.audioIdx}`, String(fix.sampleRate));
  }
  pushPreservedVideoTimescaleArgs(ffArgs, container, inputStreams);
  if (isMovieContainer(container)) {
    ffArgs.push("-movflags", "+faststart");
  }
  pushMp4MetadataTagsArgs(ffArgs, container);
  if (targetVersion && targetVersion !== installedNormalizerVersion()) {
    ffArgs.push("-metadata", `gpu_normalize_version=${targetVersion}`);
  }
  ffArgs.push(String(tmpOutputFilePath));
  return renderShellCommand(ffArgs);
}

function validateTargetedRefreshOutput({ inputStreams, outputProbe, container, fixes, chapterFix = null, targetVersion }) {
  const before = (Array.isArray(inputStreams) ? inputStreams : [])
    .filter((stream) => !isRegeneratedChapterCarrier(container, stream));
  const after = (Array.isArray(outputProbe?.streams) ? outputProbe.streams : [])
    .filter((stream) => !isRegeneratedChapterCarrier(container, stream));
  for (const type of ["video", "audio", "subtitle"]) {
    const beforeType = before.filter((stream) => stream.codec_type === type);
    const afterType = after.filter((stream) => stream.codec_type === type);
    if (beforeType.length !== afterType.length) {
      throw new Error(`Targeted refresh changed ${type} stream count (${beforeType.length} -> ${afterType.length})`);
    }
  }
  const beforeAudio = before.filter((stream) => stream.codec_type === "audio");
  const afterAudio = after.filter((stream) => stream.codec_type === "audio");
  for (let i = 0; i < beforeAudio.length; i += 1) {
    if (Number(beforeAudio[i].channels) !== Number(afterAudio[i].channels)) {
      throw new Error(`Targeted refresh changed audio stream #${i} channel count (${beforeAudio[i].channels} -> ${afterAudio[i].channels})`);
    }
  }
  for (const fix of fixes) {
    const updated = afterAudio[fix.audioIdx];
    const codec = String(updated?.codec_name || "").toLowerCase();
    const layout = String(updated?.channel_layout || "").trim();
    if (codec !== "aac" || layout !== fix.targetLayout) {
      throw new Error(`Targeted refresh did not produce standard ${fix.targetLayout} AAC on audio #${fix.audioIdx} (got codec=${codec || "none"} layout=${layout || "none"})`);
    }
  }
  if (chapterFix) {
    const remainingBad = findOutOfDurationChapterFixes(outputProbe);
    if (remainingBad) {
      throw new Error(`Targeted refresh left ${remainingBad.droppedCount} out-of-duration chapter(s) in output`);
    }
    const outputChapters = Array.isArray(outputProbe?.chapters) ? outputProbe.chapters : [];
    if (outputChapters.length !== chapterFix.playableCount) {
      throw new Error(`Targeted refresh chapter count mismatch (expected ${chapterFix.playableCount}, got ${outputChapters.length})`);
    }
  }
  if (targetVersion && targetVersion !== "dev") {
    const stamped = String(outputProbe?.format?.tags?.gpu_normalize_version || "").trim();
    if (stamped !== targetVersion) {
      throw new Error(`Targeted refresh output version tag mismatch (expected ${targetVersion}, got ${stamped || "none"})`);
    }
  }
}

async function runTargetedVersionRefresh({
  args,
  refreshPlan,
  runtimeConfig,
  pluginStartedAt,
  runShell,
}) {
  const { audioConfig, outputPathConfig } = runtimeConfig;
  const container = outputPathConfig.container || outputPathConfig.audioCompatibilityContainer;
  const inputFile = String(args.inputFileObj._id);
  const inputStreams = args.inputFileObj.ffProbeData.streams;
  const { tmpOutputFilePath, outputFilePath } = outputPathConfig;
  const { fromVersion, toVersion, fixes, chapterFix = null } = refreshPlan;
  const parts = [];
  if (fixes.length) parts.push(`${fixes.length} audio stream(s) (${fixes.map((fix) => `a:${fix.audioIdx}->${fix.targetLayout}`).join(", ")})`);
  if (chapterFix) parts.push(`drop ${chapterFix.droppedCount} out-of-duration chapter(s)`);
  const summary = parts.join(" + ");
  args.jobLog(`GPU Normalize Audio: version refresh (${fromVersion} -> ${toVersion}) repairing ${summary}; video and valid streams stream-copied unchanged.`);

  let chapterMetaPath = null;
  if (chapterFix) {
    chapterMetaPath = path.join(path.dirname(tmpOutputFilePath), `.refresh-chapters-${randomUUID()}.ffmeta`);
    fs.writeFileSync(chapterMetaPath, buildCleanChapterMetadata(chapterFix.playableChapters), { mode: 0o600 });
  }
  const command = buildTargetedRefreshCommand({
    ffmpegPath: args.ffmpegPath,
    inputFile,
    inputStreams,
    container,
    fixes,
    chapterMetaPath,
    audioBitrate: audioConfig.audioBitrate,
    tmpOutputFilePath,
    targetVersion: toVersion,
  });

  return await runResourceTask(args, "cpu", async () => {
    try {
      const encodeRes = await runShell(command, { args, label: "targeted version refresh" });
      if (encodeRes.code !== 0) {
        throw new Error(`Targeted version refresh FFmpeg failed (exit ${encodeRes.code}): ${String(encodeRes.output || "").slice(-400)}`);
      }
      logProfileStage(args, { scope: "plugin", name: "targeted_refresh", wall_sec: encodeRes.wallSec });

      const tools = mediaTools(args);
      const outputProbe = inspectMedia(tmpOutputFilePath, tools.ffprobe);
      validateTargetedRefreshOutput({
        inputStreams,
        outputProbe,
        container,
        fixes,
        chapterFix,
        targetVersion: toVersion,
      });

      // A cache move during the rename leaves a second copy under the old name.
      const publishRes = await runShell(`mv -f ${q(tmpOutputFilePath)} ${q(outputFilePath)} && { rm -f ${q(tmpOutputFilePath)} || true; }`, {
        args,
        label: "publish targeted refresh output",
      });
      if (publishRes.code !== 0) {
        throw new Error(`Targeted version refresh publish failed (exit ${publishRes.code})`);
      }

      args.variables = {
        ...args.variables,
        gpuNormalizeAudioHandoff: {
          schema: "media-audio-handoff.sanity.v1",
          status: "pass",
          source: { file: inputFile },
          candidate: { file: outputFilePath },
        },
        gpuNormalizeVersionRefresh: {
          fromVersion,
          toVersion,
          fixes,
          ...(chapterFix ? { droppedOutOfDurationChapters: chapterFix.droppedCount } : {}),
        },
      };
      logProfileStage(args, { scope: "plugin", name: "whole_plugin", wall_sec: (Date.now() - pluginStartedAt) / 1000 });
      args.jobLog(`GPU Normalize Audio targeted refresh complete (${fromVersion} -> ${toVersion}): repaired ${summary}.`);
      if (typeof args.updateWorker === "function") args.updateWorker({ percentage: 100, ETA: "0:00:00" });
      return { outputFileObj: { _id: outputFilePath }, outputNumber: 1, variables: args.variables };
    } catch (error) {
      fs.rmSync(tmpOutputFilePath, { force: true });
      throw error;
    } finally {
      if (chapterMetaPath) fs.rmSync(chapterMetaPath, { force: true });
    }
  });
}

module.exports = {
  buildCleanChapterMetadata,
  buildTargetedRefreshCommand,
  detectTargetedRefresh,
  findAacPceLayoutFixes,
  findOutOfDurationChapterFixes,
  isAlreadyNormalized96kMp4,
  runTargetedVersionRefresh,
  validateTargetedRefreshOutput,
};
