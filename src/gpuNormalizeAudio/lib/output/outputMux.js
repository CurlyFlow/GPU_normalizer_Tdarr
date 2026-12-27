"use strict";

const path = require("node:path");
const { renderShellCommand } = require("../commandRenderer");
const { inputDefaults } = require("../audio/audioInputDefaults");
const { wireMp4ChapterMetadataInput } = require("../media/container/mediaIsoCarriers");
const {
  exactMovieTimescale,
  privateAacMovieArgs,
  buildCopyOriginalAudioSpecs,
  buildFinalAudioSpecs,
  coarseAudioStartShift,
  directMuxInputFormatForPlan,
  directNormalizedSpec,
  encodedDirectNormalizedSpec,
  isEmbeddedTextSubtitle,
  isMovieContainer,
  pushAacEncodeArgs,
  pushBasePackageMaps,
  pushCanonicalMp4StreamLanguageArgs,
  pushChapterCarrierExclusions,
  pushContainerCopyCodecs,
  pushMp4CleanSubtitleArgs,
  pushMp4ConvertibleSubtitleArgs,
  pushMp4MetadataTagsArgs,
  pushPlexMp4VideoTagArgs,
  pushPreservedVideoTimescaleArgs,
  pushOutputAudioCodecs,
  pushOutputAudioMetadata,
  shiftedInputs,
  sourceAudioSpec,
  sourceVideoTimescale,
  unfilledInputShift,
} = require("./outputAudioSpecs");

const LEGACY_SUBTITLE_CHARENC = "CP1252";

function buildCopyOriginalCommand({
  ffmpegPath,
  inputFile,
  inputStreams = [],
  container,
  audioSpecs = null,
  audioStreams = [],
  audioPlansToCopy = null,
  audioBitrate = inputDefaults.audioBitrate,
  tmpOutputFilePath,
}) {
  const resolvedAudioSpecs = audioSpecs || buildCopyOriginalAudioSpecs(audioStreams, audioPlansToCopy);
  const copyArgs = [
    ffmpegPath, "-hide_banner", "-nostats", "-nostdin", "-progress", "pipe:2", "-y", "-i", inputFile,
  ];
  pushBasePackageMaps(copyArgs, resolvedAudioSpecs, { container, inputStreams });
  pushContainerCopyCodecs(copyArgs);
  pushMp4CleanSubtitleArgs(copyArgs, container, inputStreams);
  pushOutputAudioCodecs(copyArgs, resolvedAudioSpecs, { audioBitrate, container });
  pushOutputAudioMetadata(copyArgs, resolvedAudioSpecs, inputStreams, container);
  pushMp4MetadataTagsArgs(copyArgs, container);
  pushPreservedVideoTimescaleArgs(copyArgs, container, inputStreams);
  copyArgs.push(tmpOutputFilePath);
  return renderShellCommand(copyArgs);
}

function buildPromotedFinalMuxCommand({
  ffmpegPath,
  inputFile,
  inputStreams,
  resolvedAudioSpecs,
  container,
  effectiveOutputContainer,
  audioBitrate,
  movieTimescale,
  normalizedInputOffsets,
  preserveInputTimestamps,
  inputFormatStartTime,
  cp1252Subtitles,
  chapterMetaPath = null,
  tmpOutputFilePath,
}) {
  const shift = coarseAudioStartShift(inputStreams, inputFormatStartTime);
  const muxPrefix = [ffmpegPath, "-hide_banner", "-nostats", "-nostdin", "-progress", "pipe:2", "-y"];
  if (preserveInputTimestamps) muxPrefix.push("-copyts");
  let inputArgs = shiftedInputs(["-i", inputFile], shift);
  let nextInputIndex = 1;
  for (const spec of resolvedAudioSpecs) {
    if (spec.kind !== "normalizedFile") continue;
    const offset = normalizedInputOffsets?.get?.(spec.plan.normalizedAudio) || shift;
    if (offset) inputArgs.push("-itsoffset", String(offset));
    inputArgs.push("-i", spec.plan.normalizedAudio);
    nextInputIndex += 1;
  }
  const retainedVideos = inputStreams.filter((stream) => (stream.codec_type || stream.type) === "video");
  const retainedSubtitles = inputStreams.filter((stream) => (stream.codec_type || stream.type) === "subtitle");
  const retainedOthers = inputStreams.filter((stream) => !["video", "audio", "subtitle"].includes(stream.codec_type || stream.type));
  const inBand = new Set(retainedVideos.filter((stream) => stream.codec_name === "hevc" && stream.extradata_size === 23));
  let inBandInputIndex = null;
  if (inBand.size > 0) {
    inBandInputIndex = nextInputIndex;
    nextInputIndex += 1;
    inputArgs.push("-fflags", "+nofillin", ...shiftedInputs(["-i", inputFile], unfilledInputShift(shift, inputFormatStartTime)));
  }
  const cp1252Requested = new Set(Array.isArray(cp1252Subtitles) ? cp1252Subtitles : []);
  const cp1252 = new Set(retainedSubtitles.filter((stream) => isEmbeddedTextSubtitle(stream) && cp1252Requested.has(stream.index)));
  let cp1252InputIndex = null;
  if (cp1252.size > 0) {
    cp1252InputIndex = nextInputIndex;
    nextInputIndex += 1;
    inputArgs.push("-sub_charenc", LEGACY_SUBTITLE_CHARENC, ...shiftedInputs(["-i", inputFile], shift));
  }
  let outputArgs = [];
  retainedVideos.forEach((stream, vIdx) => {
    const srcIdx = inBand.has(stream) ? inBandInputIndex : 0;
    const selector = Number.isInteger(stream.index) && stream.index >= 0 ? `${srcIdx}:${stream.index}` : `${srcIdx}:v:${vIdx}`;
    outputArgs.push("-map", selector);
  });
  resolvedAudioSpecs.forEach((spec) => outputArgs.push("-map", spec.mapArg));
  retainedSubtitles.forEach((stream, sIdx) => {
    const srcIdx = cp1252.has(stream) ? cp1252InputIndex : 0;
    const selector = Number.isInteger(stream.index) && stream.index >= 0 ? `${srcIdx}:${stream.index}` : `${srcIdx}:s:${sIdx}`;
    outputArgs.push("-map", selector);
  });
  retainedOthers.forEach((stream) => {
    if (Number.isInteger(stream.index) && stream.index >= 0) outputArgs.push("-map", `0:${stream.index}`);
  });
  outputArgs.push("-map_chapters", "0", "-map_metadata", "0");
  if (chapterMetaPath) {
    ({ inputs: inputArgs, outputs: outputArgs } = wireMp4ChapterMetadataInput(inputArgs, outputArgs, chapterMetaPath));
  }
  pushChapterCarrierExclusions(outputArgs, effectiveOutputContainer, inputStreams);
  pushContainerCopyCodecs(outputArgs);
  retainedVideos.forEach((stream, videoOrdinal) => {
    pushPlexMp4VideoTagArgs(outputArgs, videoOrdinal, stream.codec_name);
    if (inBand.has(stream)) {
      outputArgs.push(`-bsf:v:${videoOrdinal}`, "hevc_mp4toannexb");
    }
  });
  pushMp4ConvertibleSubtitleArgs(outputArgs, retainedSubtitles);
  pushMp4CleanSubtitleArgs(outputArgs, effectiveOutputContainer, retainedSubtitles);
  pushOutputAudioCodecs(outputArgs, resolvedAudioSpecs, { audioBitrate, container });
  pushOutputAudioMetadata(outputArgs, resolvedAudioSpecs, inputStreams, effectiveOutputContainer);
  const originalAudio = inputStreams.filter((stream) => (stream.codec_type || stream.type) === "audio");
  const outputStreams = [
    ...retainedVideos,
    ...resolvedAudioSpecs.map((spec) => {
      const src = spec.kind === "source" ? spec.stream : originalAudio[spec.plan?.sourceAudioIdx];
      return {
        ...src,
        tags: { ...(src?.tags || {}), ...(spec.language ? { language: spec.language } : {}) },
      };
    }),
    ...retainedSubtitles,
    ...retainedOthers,
  ];
  pushCanonicalMp4StreamLanguageArgs(outputArgs, outputStreams);
  pushMp4MetadataTagsArgs(outputArgs, effectiveOutputContainer);
  const videoScale = sourceVideoTimescale(retainedVideos);
  if (videoScale) outputArgs.push("-video_track_timescale", videoScale);
  if (movieTimescale !== null) outputArgs.push("-movie_timescale", String(exactMovieTimescale([movieTimescale])));
  outputArgs.push(tmpOutputFilePath);
  return renderShellCommand([...muxPrefix, ...inputArgs, ...outputArgs]);
}

function buildFinalMuxCommand({
  ffmpegPath,
  inputFile,
  inputStreams = [],
  audioSpecs = null,
  audioPlans = [],
  skippedAudioPlans = [],
  container,
  outputContainer = null,
  inputContainer = "",
  audioStreams = [],
  audioBitrate = inputDefaults.audioBitrate,
  movieTimescale = null,
  normalizedInputOffsets = null,
  preserveInputTimestamps = false,
  inputFormatStartTime = null,
  cp1252Subtitles = [],
  chapterMetaPath = null,
  tmpOutputFilePath,
}) {
  const resolvedAudioSpecs = audioSpecs || buildFinalAudioSpecs(audioPlans, skippedAudioPlans, audioStreams);
  const effectiveOutputContainer = outputContainer
    || (tmpOutputFilePath ? path.extname(String(tmpOutputFilePath)).slice(1).toLowerCase() : "")
    || container;
  const promoteMkvToMp4 = isMovieContainer(effectiveOutputContainer)
    && String(inputContainer || "").replace(/^\./, "").trim().toLowerCase() === "mkv";
  if (promoteMkvToMp4) {
    return buildPromotedFinalMuxCommand({
      ffmpegPath,
      inputFile,
      inputStreams,
      resolvedAudioSpecs,
      container,
      effectiveOutputContainer,
      audioBitrate,
      movieTimescale,
      normalizedInputOffsets,
      preserveInputTimestamps,
      inputFormatStartTime,
      cp1252Subtitles,
      chapterMetaPath,
      tmpOutputFilePath,
    });
  }
  const muxArgs = [ffmpegPath, "-hide_banner", "-nostats", "-nostdin", "-progress", "pipe:2", "-y"];
  if (preserveInputTimestamps) muxArgs.push("-copyts");
  muxArgs.push("-i", inputFile);
  for (const spec of resolvedAudioSpecs) {
    if (spec.kind !== "normalizedFile") continue;
    const offset = normalizedInputOffsets?.get?.(spec.plan.normalizedAudio);
    if (offset) muxArgs.push("-itsoffset", String(offset));
    muxArgs.push("-i", spec.plan.normalizedAudio);
  }
  pushBasePackageMaps(muxArgs, resolvedAudioSpecs, { container: effectiveOutputContainer, inputStreams });
  pushContainerCopyCodecs(muxArgs);
  pushMp4CleanSubtitleArgs(muxArgs, effectiveOutputContainer, inputStreams);
  pushOutputAudioCodecs(muxArgs, resolvedAudioSpecs, { audioBitrate, container });
  pushOutputAudioMetadata(muxArgs, resolvedAudioSpecs, inputStreams, effectiveOutputContainer);
  pushMp4MetadataTagsArgs(muxArgs, effectiveOutputContainer);
  pushPreservedVideoTimescaleArgs(muxArgs, effectiveOutputContainer, inputStreams);
  if (movieTimescale !== null) muxArgs.push("-movie_timescale", String(exactMovieTimescale([movieTimescale])));
  muxArgs.push(tmpOutputFilePath);
  return renderShellCommand(muxArgs);
}

function buildDirectMuxCommand({
  enabled,
  ffmpegPath,
  inputFile,
  inputStreams = [],
  noProgress,
  quietLog,
  directMuxInputPlans,
  audioPlans,
  skippedAudioPlans,
  valuesByPlan,
  threadQueueSize,
  container,
  audioStreams,
  audioBitrate = inputDefaults.audioBitrate,
  tmpOutputFilePath,
  rawInputAudioArgs,
  rawInputPathFor = (plan) => plan.fifoOutput,
  encodedInputPlanIds = [],
  encodeSampleRateArgsFor,
  encodeThreadArgs,
}) {
  if (!enabled) return "";
  const encodedInputPlanIdSet = new Set(encodedInputPlanIds);

  const directMuxArgs = [
    ffmpegPath, "-hide_banner", ...(noProgress || quietLog ? ["-loglevel", "error"] : []), "-nostats", "-nostdin",
    ...(noProgress ? [] : ["-progress", "pipe:2"]), "-y", "-i", inputFile,
  ];
  const directMuxInputIndex = new Map(directMuxInputPlans.map((plan, idx) => [plan.idx, idx + 1]));
  for (const plan of directMuxInputPlans) {
    const values = valuesByPlan.get(plan.idx);
    if (threadQueueSize > 0) directMuxArgs.push("-thread_queue_size", String(threadQueueSize));
    if (encodedInputPlanIdSet.has(plan.idx)) {
      directMuxArgs.push("-f", "aac", "-i", rawInputPathFor(plan));
    } else {
      directMuxArgs.push("-f", directMuxInputFormatForPlan(plan), ...rawInputAudioArgs(plan, values), "-i", rawInputPathFor(plan));
    }
  }
  const audioSpecs = [
    ...audioPlans.map((plan) => {
      const inputIndex = directMuxInputIndex.get(plan.idx);
      if (!inputIndex) throw new Error(`GPU direct mux missing normalized input for stream ${plan.idx}`);
      if (encodedInputPlanIdSet.has(plan.idx)) return encodedDirectNormalizedSpec(plan, inputIndex);
      return directNormalizedSpec(plan, inputIndex, valuesByPlan.get(plan.idx));
    }),
    ...skippedAudioPlans.map((plan) => sourceAudioSpec(plan, audioStreams)),
  ];
  pushBasePackageMaps(directMuxArgs, audioSpecs, { container, inputStreams });
  pushContainerCopyCodecs(directMuxArgs);
  pushMp4CleanSubtitleArgs(directMuxArgs, container, inputStreams);
  pushOutputAudioCodecs(directMuxArgs, audioSpecs, {
    audioBitrate,
    container,
    encodeSampleRateArgsFor,
    encodeThreadArgs,
  });
  pushMp4MetadataTagsArgs(directMuxArgs, container);
  pushPreservedVideoTimescaleArgs(directMuxArgs, container, inputStreams);
  pushOutputAudioMetadata(directMuxArgs, audioSpecs, inputStreams, container);
  directMuxArgs.push(tmpOutputFilePath);
  return renderShellCommand(directMuxArgs);
}

function buildDirectRawAudioEncodeCommand({
  enabled,
  ffmpegPath,
  noProgress,
  quietLog,
  plan,
  values,
  rawInputAudioArgs,
  rawInputPath,
  outputFormat = "",
  outputPath = plan.normalizedAudio,
  encodeSampleRateArgsFor,
  encodeThreadArgs,
  audioBitrate = inputDefaults.audioBitrate,
}) {
  if (!enabled) return "";
  const encodeRateArgs = encodeSampleRateArgsFor(plan);
  const codecThreadArgs = encodeThreadArgs(plan);
  const encodeArgs = [
    ffmpegPath, "-hide_banner", ...(noProgress || quietLog ? ["-loglevel", "error"] : []), "-nostats", "-nostdin",
    ...(noProgress ? [] : ["-progress", "pipe:2"]), "-y",
    "-f", directMuxInputFormatForPlan(plan), ...rawInputAudioArgs(plan, values), "-i", rawInputPath,
  ];
  if (encodeRateArgs[0] === "-ar" && encodeRateArgs[1]) encodeArgs.push("-ar", encodeRateArgs[1]);
  if (codecThreadArgs[0] === "-threads" && codecThreadArgs[1]) encodeArgs.push("-threads", codecThreadArgs[1]);
  pushAacEncodeArgs(encodeArgs, 0, audioBitrate);
  if (outputFormat) encodeArgs.push("-f", outputFormat);
  encodeArgs.push(...privateAacMovieArgs(outputPath, outputFormat));
  encodeArgs.push(outputPath);
  return renderShellCommand(encodeArgs);
}

module.exports = {
  buildCopyOriginalCommand,
  buildDirectMuxCommand,
  buildDirectRawAudioEncodeCommand,
  buildFinalMuxCommand,
};
