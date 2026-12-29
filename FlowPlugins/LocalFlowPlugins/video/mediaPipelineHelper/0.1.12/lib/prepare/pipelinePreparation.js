"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { recoverInput } = require("./pipelineInputRecovery");
const { bindPreparationMap } = require("../pipeline/pipelinePreparationMap");
const { bindSubtitleExtractions } = require("./pipelineSubtitleEvidence");
const {
  detectCp1252SubtitleStreams,
  subtitleCues,
  visibleCues,
} = require("../media/evidence/mediaSubtitleEvidence");
const { mediaTools } = require("../media/evidence/mediaTools");
const {
  MP4_CONVERTIBLE_SUBTITLE_CODECS,
  buildMkvToMp4PromotionArgs,
  canPromoteMkvToMp4,
  isEmbeddedTextSubtitle,
  mkvNegativeStartShift,
  pushChapterCarrierExclusions,
  pushMp4MetadataTagsArgs,
  shiftedInputs,
} = require("../output/containerPromotionPolicy");
const { isRegeneratedChapterCarrier } = require("../audio/audioChannelHelpers");

function isDescriptive(stream, includeSdh) {
  const title = String(stream.tags?.title || "").toLowerCase();
  return title.includes("commentary") || title.includes("description") || (includeSdh && title.includes("sdh"));
}

function hasUnwantedLanguage(stream, languages) {
  const language = stream.tags?.language;
  return typeof language === "string" && !languages.includes(language.toLowerCase());
}

// Streams that share language and kind stay apart: the first keeps the plain name,
// later ones carry their ordinal before the language, where Plex and Arr still read it.
function extractionTarget(original, stream, ordinal = 1) {
  const language = String(stream.tags?.language || "");
  if (!/^[a-zA-Z0-9-]*$/.test(language)) throw new Error("Subtitle language cannot form a safe companion name");
  const kind = stream.disposition?.hearing_impaired ? ".sdh" : (stream.disposition?.forced ? ".forced" : "");
  const extension = path.extname(original);
  return `${original.slice(0, -extension.length)}${ordinal > 1 ? `.${ordinal}` : ""}.${language}${kind}.srt`;
}

// MP4 mov_text derives each cue end from the next sample and the muxer forces
// strictly increasing DTS, so overlapping cues cannot survive embedding. Their
// SRT companion carries them; Finish verifies it exactly against the source
// stream. Without a readable companion the stream stays embedded and verified.
function companionOverlaps(target) {
  try {
    let end = null;
    for (const cue of visibleCues(subtitleCues(fs.readFileSync(target, "utf8")))) {
      if (end !== null && cue.start < end) return true;
      end = end === null || cue.end > end ? cue.end : end;
    }
  } catch { return false; }
  return false;
}

function isValidCp1252SubtitleList(value) {
  return Array.isArray(value)
    && value.length <= 256
    && value.every((index, i) => Number.isInteger(index) && index >= 0 && (i === 0 || index > value[i - 1]));
}

const DRM_CODEC_TAGS = new Set(["enca", "encv", "encs"]);

function assertRetainedCodecs(retained) {
  for (const stream of retained) {
    if (!["video", "audio", "subtitle"].includes(stream.codec_type)) continue;
    const codec = String(stream.codec_name || "").trim().toLowerCase();
    const tag = String(stream.codec_tag_string || "").trim().toLowerCase();
    if (!codec || codec === "none" || codec === "unknown" || DRM_CODEC_TAGS.has(tag)) {
      throw new Error(
        `Retained ${stream.codec_type} stream #${stream.index} `
        + `(language=${stream.tags?.language || "und"}, tag=${tag || "none"}) `
        + `has an unknown or DRM-encrypted codec (${codec || "none"}); original package retained`,
      );
    }
  }
}

function isDroppableDrmStream(stream) {
  const tag = String(stream.codec_tag_string || "").trim().toLowerCase();
  return (stream.codec_type === "audio" && tag === "enca")
    || (stream.codec_type === "subtitle" && tag === "encs");
}

function drmStreamRecord(stream) {
  return {
    index: stream.index,
    type: stream.codec_type,
    language: stream.tags?.language || "und",
    tag: String(stream.codec_tag_string || "").trim().toLowerCase(),
  };
}

function planPreparation(file, original, settings, exists = fs.existsSync, cp1252Subtitles = []) {
  const streams = file.ffProbeData?.streams;
  if (!Array.isArray(streams) || streams.length === 0) {
    throw new Error("Media stream metadata is unavailable; refresh the probe before preparation");
  }
  const permittedSubtitles = streams.filter((s) => s.codec_type === "subtitle"
    && !settings.removeSubtitleCodecs.includes(s.codec_name)
    && !hasUnwantedLanguage(s, settings.keepLanguages)
    && !(settings.removeCommentary && isDescriptive(s, settings.removeSdh)));
  const droppedDrmSubtitles = permittedSubtitles.filter(isDroppableDrmStream);
  const subtitles = permittedSubtitles.filter((s) => !isDroppableDrmStream(s));
  // Every text stream MP4 would carry as mov_text gets a companion, so overlap has a home.
  const extractable = subtitles.filter((s) => MP4_CONVERTIBLE_SUBTITLE_CODECS.has(s.codec_name));
  const targets = new Map(), ordinals = new Map();
  for (const stream of extractable) {
    if (isDescriptive(stream, false)) continue;
    const plain = extractionTarget(original, stream);
    const ordinal = (ordinals.get(plain) || 0) + 1;
    ordinals.set(plain, ordinal);
    targets.set(extractionTarget(original, stream, ordinal), stream.index);
  }
  const companionOnly = [...targets].filter(([target]) => exists(target) && companionOverlaps(target)).map(([, index]) => index);
  const audio = streams.filter((s) => s.codec_type === "audio");
  const keptAudio = audio.filter((s) => !hasUnwantedLanguage(s, settings.keepLanguages)
    && !(settings.removeCommentary && isDescriptive(s, true)));
  const preferredAudio = keptAudio.length ? keptAudio : audio;
  const usablePreferredAudio = preferredAudio.filter((s) => !isDroppableDrmStream(s));
  const selectedAudio = usablePreferredAudio.length > 0 ? usablePreferredAudio : preferredAudio;
  const droppedDrmAudio = preferredAudio.filter((s) => !selectedAudio.includes(s));
  const droppedDrmStreams = [...droppedDrmSubtitles, ...droppedDrmAudio].map(drmStreamRecord);
  const keep = new Set([...subtitles.filter(stream => !companionOnly.includes(stream.index)),
    ...selectedAudio].map((s) => s.index));
  const removed = streams.filter((s) => {
    if (["audio", "subtitle"].includes(s.codec_type)) return !keep.has(s.index);
    if (isRegeneratedChapterCarrier(file.container, s)) return false;
    return ["attachment", "data"].includes(s.codec_type)
      || ["none", "png", "bmp", "mjpeg"].includes(s.codec_name)
      || Number(s.disposition?.attached_pic) === 1;
  });
  const retained = streams.filter(stream => !removed.includes(stream));
  assertRetainedCodecs(retained);
  // Clean MKVs stay untouched for single-hop promotion in GPU Normalize Audio.
  // When Media prepare must already remux to drop streams/attachments, promote
  // directly to MP4 so FFmpeg's matroska muxer cannot corrupt in-band HEVC,
  // early AC3, or Opus CodecDelay timestamps.
  const remuxRequired = removed.length > 0;
  const promoteMp4 = remuxRequired && canPromoteMkvToMp4(file.container, retained);
  const container = promoteMp4 ? "mp4" : file.container;
  let inputs;
  let outputs;
  let inputShift = null;
  if (promoteMp4) {
    ({ inputs, outputs, shift: inputShift } = buildMkvToMp4PromotionArgs({
      inputFile: file._id,
      retainedStreams: retained,
      formatStartTime: file.ffProbeData?.format?.start_time,
      cp1252Subtitles,
      codecArgs: ["-c", "copy"],
      outputStreams: retained,
      outputContainer: container,
      chapterCarrierStreams: streams,
      buildMaps: ({ inBand, cp1252, sourceInputFor }) => [
        ...((inBand.size || cp1252.size)
          ? retained.flatMap((stream) => ["-map", `${sourceInputFor(stream)}:${stream.index}`])
          : ["-map", "0", ...removed.flatMap((s) => ["-map", `-0:${s.index}`])]),
        "-map_metadata", "0",
        "-map_chapters", "0",
      ],
    }));
  } else {
    const isMkvInput = String(file.container || "").replace(/^\./, "").trim().toLowerCase() === "mkv";
    inputShift = (remuxRequired && isMkvInput)
      ? mkvNegativeStartShift(retained, file.ffProbeData?.format?.start_time)
      : null;
    inputs = shiftedInputs(["-i", file._id], inputShift);
    outputs = ["-map", "0", ...removed.flatMap((s) => ["-map", `-0:${s.index}`]), "-map_metadata", "0", "-map_chapters", "0", "-c", "copy"];
    pushChapterCarrierExclusions(outputs, container, streams);
    pushMp4MetadataTagsArgs(outputs, container);
  }
  const extractions = [...targets].filter(([target]) => !exists(target));
  return { changed: remuxRequired || extractions.length > 0, remuxRequired, container,
    inputs, outputs,
    inputShift,
    retainedStreamIndices: retained.map(stream => stream.index),
    droppedDrmStreams,
    subtitleTargets: [...targets].map(([file, sourceIndex]) => ({ sourceIndex, file })),
    extraOutputs: extractions.flatMap(([target, index]) => ["-map", `0:${index}`, "-c:s", "srt", target]) };
}

function rollbackCreatedSubtitles(targets) {
  if (!Array.isArray(targets)) return;
  for (const target of targets) {
    if (typeof target !== "string" || !target) continue;
    try { fs.unlinkSync(target); } catch { /* Best-effort rollback; preserve original failure. */ }
  }
}

async function prepareMedia(args, settings, runtime) {
  delete args.variables.mediaPipelinePreparation;
  delete args.variables.mediaPipelinePreparationEvidence;
  delete args.variables.mediaPipelinePreparationPlan;
  delete args.variables.mediaPipelinePreparationIntent;
  delete args.variables.mediaPipelineCreatedSubtitleTargets;
  args.inputFileObj = await recoverInput(args, runtime);
  const source = args.inputFileObj;
  const extraction = planPreparation(source, args.originalLibraryFile._id, settings);
  const createdSubtitleTargets = [];
  let extractionFailed = false;
  for (let offset = 0; offset < extraction.extraOutputs.length; offset += 5) {
    const target = extraction.extraOutputs[offset + 4];
    try {
      await runtime.extractSubtitle(args, extraction.extraOutputs[offset + 1], target);
      createdSubtitleTargets.push(target);
    } catch (error) {
      if (error.code === "PIPELINE_CANCELLED") {
        rollbackCreatedSubtitles(createdSubtitleTargets);
        throw error;
      }
      extractionFailed = true;
    }
  }
  if (createdSubtitleTargets.length) {
    args.variables.mediaPipelineCreatedSubtitleTargets = createdSubtitleTargets;
  }
  try {
    if (extractionFailed) {
      args.inputFileObj = await runtime.probe(args.inputFileObj._id, args.inputFileObj);
      args.variables = { ...args.variables, gpuNormalizeAudioWarnings: [
        ...(args.variables.gpuNormalizeAudioWarnings || []), "subtitleExtractionFailed",
      ] };
      args.jobLog("Optional subtitle extraction failed; permitted embedded subtitles retained for final processing.");
    }
    // Companions now exist; the stream selection reads them like every later planner.
    const basePlan = planPreparation(source, args.originalLibraryFile._id, settings);
    const promoteTextSubs = (basePlan.remuxRequired && basePlan.container === "mp4"
      && String(source.container || "").toLowerCase() === "mkv")
      ? source.ffProbeData.streams.filter(stream => basePlan.retainedStreamIndices.includes(stream.index) && isEmbeddedTextSubtitle(stream))
      : [];
    const cp1252Subtitles = promoteTextSubs.length
      ? detectCp1252SubtitleStreams(source._id, promoteTextSubs.map(stream => stream.index), mediaTools(args).ffmpeg)
      : [];
    const plan = cp1252Subtitles.length
      ? planPreparation(source, args.originalLibraryFile._id, settings, undefined, cp1252Subtitles)
      : basePlan;
    if (plan.droppedDrmStreams.length > 0) {
      for (const stream of plan.droppedDrmStreams) {
        args.jobLog(`Dropped DRM-encrypted ${stream.type} stream #${stream.index} (language=${stream.language}, tag=${stream.tag}); usable streams retained.`);
      }
      const existingWarnings = Array.isArray(args.variables.gpuNormalizeAudioWarnings)
        ? args.variables.gpuNormalizeAudioWarnings : [];
      if (!existingWarnings.includes("droppedDrmStreams")) {
        args.variables = { ...args.variables, gpuNormalizeAudioWarnings: [...existingWarnings, "droppedDrmStreams"] };
      }
    }
    const subtitles = bindSubtitleExtractions(plan.subtitleTargets, extractionFailed);
    const prepared = plan.remuxRequired ? await runtime.execute(args, {
      label: "Preparing selected streams and subtitle companions", container: plan.container,
      inputs: plan.inputs, outputs: plan.outputs, carrierSource: source._id,
      inputShift: plan.inputShift }) : args.inputFileObj;
    args.variables.mediaPipelinePreparation = bindPreparationMap(source, prepared,
      plan.retainedStreamIndices, args.originalLibraryFile._id);
    args.variables.mediaPipelinePreparationPlan = {
      sourceId: source._id,
      extractionFailed,
      subtitles,
      ...(cp1252Subtitles.length ? { cp1252Subtitles } : {}),
    };
    return prepared;
  } catch (error) {
    rollbackCreatedSubtitles(createdSubtitleTargets);
    delete args.variables.mediaPipelineCreatedSubtitleTargets;
    throw error;
  }
}

module.exports = { isValidCp1252SubtitleList, planPreparation, prepareMedia, rollbackCreatedSubtitles };
