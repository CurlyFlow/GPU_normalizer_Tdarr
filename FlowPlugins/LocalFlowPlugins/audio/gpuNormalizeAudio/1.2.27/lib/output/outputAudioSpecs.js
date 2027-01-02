"use strict";

const {
  aacEncodeChannelLayout,
  primaryAudioChannels,
  shouldEncodeCopiedAudioForMp4,
  sourceChannelLayout,
} = require("../audio/audioChannelHelpers");
const { isMovieContainer } = require("./movieClockMath");
const { pushChapterCarrierExclusions } = require("./containerPromotionPolicy");

function pushContainerCopyCodecs(args) {
  args.push("-c:v", "copy", "-c:s", "copy", "-c:t", "copy", "-c:d", "copy");
}

function pushAacEncodeArgs(args, audioIdx, audioBitrate) {
  args.push(`-c:a:${audioIdx}`, "aac", `-b:a:${audioIdx}`, audioBitrate);
}

function normalizedEncodeSpec(spec) {
  return spec.kind === "directNormalized" && spec.plan;
}

function directMuxInputFormatForPlan(plan) {
  return plan.rawGpuFormat;
}

function pushAudioCodec(args, audioIdx, { container, stream, audioBitrate }) {
  if (shouldEncodeCopiedAudioForMp4(container, stream)) {
    const rawLayout = sourceChannelLayout(stream, primaryAudioChannels(stream, 0));
    const targetLayout = aacEncodeChannelLayout(rawLayout);
    // Set exact link timebase 1/SR and integer sample PTS N (avoids IEEE-754 truncation in N/SR/TB)
    // so FFmpeg's AAC encoder emits uniform 1024-sample stts on coarse MKVs.
    const filter = targetLayout && targetLayout !== rawLayout
      ? `channelmap=channel_layout=${targetLayout},asettb=1/sr,asetpts=N`
      : "asettb=1/sr,asetpts=N";
    args.push(`-filter:a:${audioIdx}`, filter);
    pushAacEncodeArgs(args, audioIdx, audioBitrate);
    return;
  }
  args.push(`-c:a:${audioIdx}`, "copy");
}

function sourceAudioSpec(plan, audioStreams) {
  return {
    kind: "source",
    mapArg: `0:a:${plan.sourceAudioIdx}`,
    language: plan.language,
    stream: audioStreams[plan.sourceIdx],
  };
}

function sourceStreamSpec(stream, idx) {
  return {
    kind: "source",
    mapArg: `0:a:${idx}`,
    language: null,
    stream,
  };
}

function normalizedFileSpec(plan, inputIndex) {
  return {
    kind: "normalizedFile",
    mapArg: `${inputIndex}:a:0`,
    language: plan.language,
    plan,
  };
}

function buildCopyOriginalAudioSpecs(audioStreams, audioPlansToCopy = null) {
  return Array.isArray(audioPlansToCopy)
    ? audioPlansToCopy.map((plan) => sourceAudioSpec(plan, audioStreams))
    : audioStreams.map(sourceStreamSpec);
}

function buildFinalAudioSpecs(audioPlans, skippedAudioPlans, audioStreams, gainSkipped = new Set()) {
  let inputIndex = 0;
  return [
    ...audioPlans.map(plan => gainSkipped.has(plan.idx) && !plan.stereoFallback
      ? sourceAudioSpec(plan, audioStreams) : normalizedFileSpec(plan, ++inputIndex)),
    ...skippedAudioPlans.map((plan) => sourceAudioSpec(plan, audioStreams)),
  ];
}

function directNormalizedSpec(plan, inputIndex, values) {
  return {
    kind: "directNormalized",
    mapArg: `${inputIndex}:a:0`,
    language: plan.language,
    plan,
    values,
  };
}

function encodedDirectNormalizedSpec(plan, inputIndex) {
  return {
    kind: "encodedDirectNormalized",
    mapArg: `${inputIndex}:a:0`,
    language: plan.language,
    plan,
  };
}

function pushBasePackageMaps(args, audioSpecs, { container, inputStreams = [] } = {}) {
  args.push("-map", "0:v?");
  audioSpecs.forEach((spec) => args.push("-map", spec.mapArg));
  args.push("-map", "0:s?", "-map", "0:t?", "-map", "0:d?", "-map_chapters", "0", "-map_metadata", "0");
  pushChapterCarrierExclusions(args, container, inputStreams);
}

function pushOutputAudioCodecs(args, audioSpecs, {
  audioBitrate,
  container,
  encodeSampleRateArgsFor = null,
  encodeThreadArgs = null,
}) {
  audioSpecs.forEach((spec, audioIdx) => {
    if (spec.kind === "normalizedFile") {
      args.push(`-c:a:${audioIdx}`, "copy");
      return;
    }
    if (spec.kind === "encodedDirectNormalized") {
      args.push(`-c:a:${audioIdx}`, "copy");
      return;
    }
    if (normalizedEncodeSpec(spec)) {
      const encodeRateArgs = encodeSampleRateArgsFor ? encodeSampleRateArgsFor(spec.plan) : [];
      const codecThreadArgs = encodeThreadArgs ? encodeThreadArgs(spec.plan) : [];
      pushAacEncodeArgs(args, audioIdx, audioBitrate);
      if (encodeRateArgs[0] === "-ar" && encodeRateArgs[1]) args.push(`-ar:a:${audioIdx}`, encodeRateArgs[1]);
      if (codecThreadArgs[0] === "-threads" && codecThreadArgs[1]) args.push(`-threads:a:${audioIdx}`, codecThreadArgs[1]);
      return;
    }
    pushAudioCodec(args, audioIdx, {
      container,
      stream: spec.stream,
      audioBitrate,
    });
  });
}

function outputAudioDispositions(sources, container) {
  const dispositions = sources.map(source => {
    if (!source) throw new Error("Output audio metadata lacks its original stream");
    const flags = Object.entries(source.disposition || {});
    if (flags.some(([key, value]) => !/^[a-z0-9_]+$/.test(key) || ![0, 1].includes(value))) {
      throw new Error("Invalid original audio disposition");
    }
    return Object.fromEntries(flags);
  });
  // movenc.c enable_tracks requires an enabled audio track. When selection
  // removes every default, it enables the first output, not an arbitrary copy.
  if (isMovieContainer(container) && dispositions.length && dispositions.every(flags => flags.default === 0)) {
    dispositions[0].default = 1;
  }
  return dispositions;
}

function pushOutputAudioMetadata(args, audioSpecs, inputStreams, container) {
  const originalAudio = inputStreams.filter(stream => stream.codec_type === "audio");
  const sources = audioSpecs.map(spec => spec.kind === "source" ? spec.stream : originalAudio[spec.plan.sourceAudioIdx]);
  const dispositions = outputAudioDispositions(sources, container);
  audioSpecs.forEach((spec, audioIdx) => {
    const source = sources[audioIdx];
    // Explicit tag assignments keep FFmpeg's automatic metadata copy for video,
    // subtitles and attachments. A per-stream -map_metadata disables it globally.
    for (const [key, value] of Object.entries(source.tags || {})) {
      if (key.toLowerCase() === "encoder") continue;
      if (!key || /[=\0]/.test(key) || typeof value !== "string" || value.includes("\0")) {
        throw new Error("Source audio metadata cannot be represented safely");
      }
      args.push(`-metadata:s:a:${audioIdx}`, `${key}=${value}`);
    }
    if (spec.language) args.push(`-metadata:s:a:${audioIdx}`, `language=${spec.language}`);
    const flags = Object.entries(dispositions[audioIdx]);
    args.push(`-disposition:a:${audioIdx}`, flags.filter(([, value]) => value === 1).map(([key]) => key).join("+") || "0");
  });
}

module.exports = {
  buildCopyOriginalAudioSpecs,
  buildFinalAudioSpecs,
  directMuxInputFormatForPlan,
  directNormalizedSpec,
  encodedDirectNormalizedSpec,
  normalizedFileSpec,
  pushAacEncodeArgs,
  pushBasePackageMaps,
  pushContainerCopyCodecs,
  pushOutputAudioCodecs,
  pushOutputAudioMetadata,
  outputAudioDispositions,
  sourceAudioSpec,
  sourceStreamSpec,
};
