"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { pluginRoot } = require("../pluginPaths");
const { installedArtifactVersion } = require("../common");
const {
  aacEncodeChannelLayout,
  isMp4Container,
  isRegeneratedChapterCarrier,
  primaryAudioChannels,
  shouldEncodeCopiedAudioForMp4,
  sourceChannelLayout,
} = require("../audio/audioChannelHelpers");

const MOVIE_CONTAINERS = new Set(["mp4", "m4v", "mov", "m4a", "ipod"]);
const MP4_CONVERTIBLE_SUBTITLE_CODECS = new Set(["subrip", "ass"]);
const MP4_COPYABLE_VIDEO = new Set(["hevc", "h264", "mpeg4", "av1", "vp9", "mpeg2video"]);
const MP4_COPYABLE_AUDIO = new Set(["aac", "ac3", "eac3", "dts", "mp3", "flac", "opus", "truehd"]);
const MP4_COPYABLE_SUBS = new Set(["mov_text", "dvd_subtitle"]);
const LEGACY_SUBTITLE_CHARENC = "CP1252";
// Complete ISO-639-1 -> ISO-639-2/T table from FFmpeg libavformat/avlanguage.c.
const ISO639_1_TO_2 = Object.fromEntries((
  "aa:aar ab:abk ae:ave af:afr ak:aka am:amh an:arg ar:ara as:asm av:ava ay:aym az:aze ba:bak be:bel bg:bul bh:bih bi:bis bm:bam bn:ben bo:bod br:bre bs:bos "
  + "ca:cat ce:che ch:cha co:cos cr:cre cs:ces cu:chu cv:chv cy:cym da:dan de:deu dv:div dz:dzo ee:ewe el:ell en:eng eo:epo es:spa et:est eu:eus fa:fas ff:ful "
  + "fi:fin fj:fij fo:fao fr:fra fy:fry ga:gle gd:gla gl:glg gn:grn gu:guj gv:glv ha:hau he:heb hi:hin ho:hmo hr:hrv ht:hat hu:hun hy:hye hz:her ia:ina id:ind "
  + "ie:ile ig:ibo ii:iii ik:ipk in:ind io:ido is:isl it:ita iu:iku iw:heb ja:jpn ji:yid jv:jav jw:jav ka:kat kg:kon ki:kik kj:kua kk:kaz kl:kal km:khm kn:kan "
  + "ko:kor kr:kau ks:kas ku:kur kv:kom kw:cor ky:kir la:lat lb:ltz lg:lug li:lim ln:lin lo:lao lt:lit lu:lub lv:lav mg:mlg mh:mah mi:mri mk:mkd ml:mal mn:mon "
  + "mo:ron mr:mar ms:msa mt:mlt my:mya na:nau nb:nob nd:nde ne:nep ng:ndo nl:nld nn:nno no:nor nr:nbl nv:nav ny:nya oc:oci oj:oji om:orm or:ori os:oss pa:pan "
  + "pi:pli pl:pol ps:pus pt:por qu:que rm:roh rn:run ro:ron ru:rus rw:kin sa:san sc:srd sd:snd se:sme sg:sag si:sin sk:slk sl:slv sm:smo sn:sna so:som sq:sqi "
  + "sr:srp ss:ssw st:sot su:sun sv:swe sw:swa ta:tam te:tel tg:tgk th:tha ti:tir tk:tuk tl:tgl tn:tsn to:ton tr:tur ts:tso tt:tat tw:twi ty:tah ug:uig uk:ukr "
  + "ur:urd uz:uzb ve:ven vi:vie vo:vol wa:wln wo:wol xh:xho yi:yid yo:yor za:zha zh:zho zu:zul"
).split(" ").map((pair) => pair.split(":")));
const MAX_MOVIE_SCALE = 2147483647n;
function clockGcd(a, b) { while (b) [a, b] = [b, a % b]; return a; }
function isMovieContainer(container) { return MOVIE_CONTAINERS.has(String(container || "").trim().toLowerCase()); }

function canonicalMp4Language(value) {
  const primary = String(value || "").trim().toLowerCase().split(/[-_]/)[0];
  if (!primary) return "und";
  if (/^[a-z]{3}$/.test(primary)) return primary;
  return ISO639_1_TO_2[primary] || "und";
}

// Match canPromoteMkvToMp4: only MP4_CONVERTIBLE_SUBTITLE_CODECS ({subrip, ass}) promote to mov_text.
function isEmbeddedTextSubtitle(stream) {
  return (stream?.codec_type || stream?.type) === "subtitle"
    && MP4_CONVERTIBLE_SUBTITLE_CODECS.has(stream.codec_name);
}

function canPromoteMkvToMp4(container, streams) {
  if (String(container || "").replace(/^\./, "").trim().toLowerCase() !== "mkv") return false;
  if (!Array.isArray(streams) || streams.length === 0) return false;
  return streams.every((stream) => {
    if (!stream || typeof stream !== "object") return false;
    if (Number(stream.disposition?.attached_pic) === 1) return false;
    const type = String(stream.codec_type || stream.type || "").toLowerCase();
    const codec = String(stream.codec_name || stream.codec || "").toLowerCase();
    if (type === "video") return MP4_COPYABLE_VIDEO.has(codec);
    if (type === "audio") return MP4_COPYABLE_AUDIO.has(codec);
    if (type === "subtitle") {
      return MP4_COPYABLE_SUBS.has(codec) || MP4_CONVERTIBLE_SUBTITLE_CODECS.has(codec);
    }
    return false;
  });
}

function sourceVideoTimescale(streams) {
  for (const stream of streams || []) {
    if ((stream.codec_type || stream.type) !== "video") continue;
    const match = String(stream.time_base || "").match(/^1\/([1-9]\d{0,9})$/);
    if (match && Number(match[1]) > 0 && Number(match[1]) <= 1000000) return match[1];
  }
  return null;
}

function pushPlexMp4VideoTagArgs(outputs, videoOrdinal, targetCodecName) {
  // Apple TV / tvOS / iOS / macOS / Safari Plex Direct Play requires `hvc1`
  // rather than FFmpeg's default `hev1` sample-entry tag on MP4 HEVC tracks.
  if (String(targetCodecName || "").toLowerCase() === "hevc") {
    outputs.push(`-tag:v:${videoOrdinal}`, "hvc1");
  }
}

function pushCanonicalMp4StreamLanguageArgs(outputs, streams) {
  (streams || []).forEach((stream, outputIndex) => {
    const rawLang = stream?.tags?.language;
    if (typeof rawLang !== "string" || !rawLang.trim()) return;
    const normalized = canonicalMp4Language(rawLang);
    if (normalized !== rawLang.trim().toLowerCase()) {
      outputs.push(`-metadata:s:${outputIndex}`, `language=${normalized}`);
    }
  });
}

function secondsToMicros(value) {
  const match = String(value ?? "0").match(/^(-?)(\d+)(?:\.(\d{1,6}))?$/);
  if (!match) return null;
  const micros = BigInt(match[2]) * 1000000n + BigInt((match[3] || "").padEnd(6, "0") || "0");
  return match[1] ? -micros : micros;
}

function microsToSeconds(micros) {
  const size = micros < 0n ? -micros : micros;
  return `${micros < 0n ? "-" : ""}${size / 1000000n}.${String(size % 1000000n).padStart(6, "0")}`;
}

// FFmpeg stream copy rescales audio from a coarse input time base (Matroska 1/1000)
// to 1/sample_rate through av_rescale_delta(). Translate every input by whole ticks
// until no copied audio starts at +-1 tick; verifiers measure common_offset.
function coarseAudioStartShift(streams, formatStartTime) {
  const originMicros = secondsToMicros(formatStartTime);
  if (originMicros === null) return null;
  let ticksPerSecond = null;
  const starts = [];
  for (const stream of streams || []) {
    if ((stream.codec_type || stream.type) !== "audio") continue;
    const base = String(stream.time_base || "").match(/^1\/([1-9]\d{0,6})$/);
    const rate = Number(stream.sample_rate);
    if (!base || !/^-?\d+$/.test(String(stream.start_pts ?? "")) || !(rate > Number(base[1]))) continue;
    const scale = BigInt(base[1]);
    if (ticksPerSecond !== null && ticksPerSecond !== scale) return null;
    ticksPerSecond = scale;
    const scaled = originMicros * scale;
    if (scaled % 1000000n !== 0n || 1000000n % scale !== 0n) return null;
    starts.push(BigInt(stream.start_pts) - scaled / 1000000n);
  }
  if (ticksPerSecond === null) return null;
  for (let shift = 0n; shift <= 8n; shift += 1n) {
    if (starts.every((start) => start + shift !== 1n && start + shift !== -1n)) {
      if (shift === 0n) return null;
      return microsToSeconds(shift * (1000000n / ticksPerSecond));
    }
  }
  return null;
}

function shiftedInputs(inputs, shift) {
  if (shift === null) return inputs;
  const shifted = [];
  for (let index = 0; index < inputs.length; index += 1) {
    if (inputs[index] === "-i") shifted.push("-itsoffset", shift);
    shifted.push(inputs[index]);
  }
  return shifted;
}

function unfilledInputShift(shift, formatStartTime) {
  const micros = (secondsToMicros(shift) ?? 0n) - (secondsToMicros(formatStartTime) ?? 0n);
  return micros === 0n ? null : microsToSeconds(micros);
}

// Single shared MKV -> MP4 promotion arg builder used by outputMux.js and
// optional pipeline preparation.
function buildMkvToMp4PromotionArgs({
  inputFile,
  retainedStreams,
  formatStartTime = null,
  cp1252Subtitles = [],
  extraInputs = [],
  extraInputCount = 0,
  buildMaps,
  codecArgs = [],
  afterSubtitleArgs = [],
  outputStreams = retainedStreams,
  outputContainer = "mp4",
  chapterCarrierStreams = retainedStreams,
}) {
  const shift = coarseAudioStartShift(retainedStreams, formatStartTime);
  const inputs = shiftedInputs(["-i", inputFile], shift);
  if (extraInputs.length > 0) inputs.push(...extraInputs);
  const retainedVideos = retainedStreams.filter((stream) => (stream.codec_type || stream.type) === "video");
  const retainedSubtitles = retainedStreams.filter((stream) => (stream.codec_type || stream.type) === "subtitle");
  const inBand = new Set(retainedVideos.filter((stream) => stream.codec_name === "hevc" && stream.extradata_size === 23));
  // nofillin prevents guessed HEVC DTS, but also suppresses audio DTS and
  // collapses copied audio timestamps. Isolate that demuxer to in-band video.
  let nextInputIndex = 1 + extraInputCount;
  let inBandInputIndex = null;
  if (inBand.size > 0) {
    inBandInputIndex = nextInputIndex;
    nextInputIndex += 1;
    inputs.push("-fflags", "+nofillin", ...shiftedInputs(["-i", inputFile], unfilledInputShift(shift, formatStartTime)));
  }
  const cp1252Requested = new Set(Array.isArray(cp1252Subtitles) ? cp1252Subtitles : []);
  const cp1252 = new Set(retainedSubtitles.filter((stream) => isEmbeddedTextSubtitle(stream) && cp1252Requested.has(stream.index)));
  let cp1252InputIndex = null;
  if (cp1252.size > 0) {
    cp1252InputIndex = nextInputIndex;
    nextInputIndex += 1;
    inputs.push("-sub_charenc:s", LEGACY_SUBTITLE_CHARENC, ...shiftedInputs(["-i", inputFile], shift));
  }
  const sourceInputFor = (stream) => (inBand.has(stream) ? inBandInputIndex : (cp1252.has(stream) ? cp1252InputIndex : 0));
  const outputs = buildMaps({ inBand, inBandInputIndex, cp1252, cp1252InputIndex, sourceInputFor });
  pushChapterCarrierExclusions(outputs, outputContainer, chapterCarrierStreams);
  if (codecArgs.length > 0) outputs.push(...codecArgs);
  retainedVideos.forEach((stream, videoOrdinal) => {
    pushPlexMp4VideoTagArgs(outputs, videoOrdinal, stream.codec_name);
    // A header-only hvcC has no parameter arrays. Feed the in-band sets
    // to movenc in Annex B form so it can build hvc1 from the first packet.
    if (inBand.has(stream)) {
      outputs.push(`-bsf:v:${videoOrdinal}`, "hevc_mp4toannexb");
    }
  });
  pushMp4ConvertibleSubtitleArgs(outputs, retainedSubtitles);
  if (afterSubtitleArgs.length > 0) outputs.push(...afterSubtitleArgs);
  pushCanonicalMp4StreamLanguageArgs(outputs, outputStreams);
  pushMp4MetadataTagsArgs(outputs, outputContainer);
  const videoScale = sourceVideoTimescale(retainedVideos);
  if (videoScale) outputs.push("-video_track_timescale", videoScale);
  return {
    shift,
    inputs,
    outputs,
    inBand,
    inBandInputIndex,
    cp1252,
    cp1252InputIndex,
    retainedVideos,
    retainedSubtitles,
    videoScale,
  };
}

function exactMovieTimescale(denominators) {
  assert.ok(Array.isArray(denominators) && denominators.length > 0 && denominators.length <= 1024);
  let scale = 1n;
  for (const value of denominators) {
    assert.match(String(value), /^[1-9]\d{0,79}$/, "Invalid movie clock denominator");
    const denominator = BigInt(value);
    assert.ok(denominator <= MAX_MOVIE_SCALE, "Movie clock denominator exceeds native bounds");
    scale = scale / clockGcd(scale, denominator) * denominator;
    assert.ok(scale <= MAX_MOVIE_SCALE, "Exact movie clock exceeds native bounds");
  }
  return Number(scale);
}

// Matching Jellyfin AAC's ff_mpeg4audio_sample_rates: no codec-rate guess.
const AAC_MOVIE_TIMESCALE = exactMovieTimescale([
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
]);

function privateAacMovieArgs(outputPath, outputFormat = "") {
  const container = outputFormat || path.extname(outputPath).slice(1).toLowerCase();
  return isMovieContainer(container) ? ["-movie_timescale", String(AAC_MOVIE_TIMESCALE)] : [];
}

function movieClockDenominator(time) {
  assert.match(String(time?.numerator), /^-?\d{1,80}$/);
  assert.match(String(time?.denominator), /^[1-9]\d{0,79}$/);
  const n = BigInt(time.numerator), d = BigInt(time.denominator);
  return d / clockGcd(n < 0n ? -n : n, d);
}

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
    if (targetLayout && targetLayout !== rawLayout) {
      args.push(`-filter:a:${audioIdx}`, `channelmap=channel_layout=${targetLayout}`);
    }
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

function pushChapterCarrierExclusions(args, container, inputStreams) {
  if (isMp4Container(container)) {
    // MOV regenerates its text chapter carrier from -map_chapters. Copying that
    // carrier as arbitrary binary data can create an additional gpmd track.
    for (const stream of inputStreams) {
      if (isRegeneratedChapterCarrier(container, stream)) {
        if (!Number.isInteger(stream.index) || stream.index < 0) throw new Error("Invalid chapter carrier index");
        args.push("-map", `-0:${stream.index}`);
      }
    }
  }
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

function installedNormalizerVersion() {
  return installedArtifactVersion(pluginRoot);
}

function pushMp4MetadataTagsArgs(args, container) {
  const normalized = String(container || "").toLowerCase();
  if (isMovieContainer(normalized)) {
    args.push("-movflags", "+use_metadata_tags");
  }
  args.push("-metadata", `gpu_normalize_version=${installedNormalizerVersion()}`);
  // FFmpeg movenc.c requires strict_std_compliance <= FF_COMPLIANCE_UNOFFICIAL (-1)
  // for Dolby Vision (dvcC/dvvC/dvwC), Stereo3D and Spherical boxes in MP4,
  // and <= FF_COMPLIANCE_EXPERIMENTAL (-2) for TrueHD in MP4.
  if (isMp4Container(normalized)) {
    args.push("-strict", "-2");
  }
}

function pushMp4ConvertibleSubtitleArgs(args, streams) {
  let subtitleCount = 0;
  for (const stream of streams) {
    if (stream.codec_type !== "subtitle") continue;
    if (MP4_CONVERTIBLE_SUBTITLE_CODECS.has(stream.codec_name)) {
      // 1/1000s matches Matroska/SRT precision and avoids FFmpeg's default 1/1000000s
      // mov_text timescale overflowing 32-bit MP4 stts sample_delta at 35m47s.
      args.push(`-c:s:${subtitleCount}`, "mov_text", `-time_base:s:${subtitleCount}`, "1/1000");
    }
    subtitleCount += 1;
  }
  return subtitleCount;
}

// FFmpeg `movenc.c` (`mov_write_subtitle_end_packet`) duplicates 2-byte empty
// end-packets on `-c:s copy` of `mov_text`, doubling packet counts and bumping
// back-to-back cues by +1ms per pass. Re-encoding `mov_text` at 1/1000s keeps
// exact cues, timestamps, tags, and packet counts in <10ms.
function pushMp4CleanSubtitleArgs(args, container, streams = []) {
  if (!isMovieContainer(container)) return 0;
  let subtitleCount = 0;
  for (const stream of streams) {
    if ((stream?.codec_type || stream?.type) !== "subtitle") continue;
    if (stream.codec_name === "mov_text") {
      args.push(`-c:s:${subtitleCount}`, "mov_text", `-time_base:s:${subtitleCount}`, "1/1000");
    }
    subtitleCount += 1;
  }
  return subtitleCount;
}

function pushPreservedVideoTimescaleArgs(args, container, inputStreams = []) {
  if (!isMovieContainer(container)) return;
  const videos = inputStreams.filter((stream) => (stream.codec_type || stream.type) === "video");
  if (videos.length > 0 && videos.every((stream) => stream.time_base === "1/1000")) {
    args.push("-video_track_timescale", "1000");
  }
}

module.exports = {
  AAC_MOVIE_TIMESCALE,
  MP4_CONVERTIBLE_SUBTITLE_CODECS,
  MP4_COPYABLE_AUDIO,
  MP4_COPYABLE_SUBS,
  MP4_COPYABLE_VIDEO,
  canPromoteMkvToMp4,
  canonicalMp4Language,
  coarseAudioStartShift,
  exactMovieTimescale,
  isEmbeddedTextSubtitle,
  isMovieContainer,
  movieClockDenominator,
  privateAacMovieArgs,
  buildCopyOriginalAudioSpecs,
  buildFinalAudioSpecs,
  buildMkvToMp4PromotionArgs,
  directMuxInputFormatForPlan,
  directNormalizedSpec,
  encodedDirectNormalizedSpec,
  normalizedFileSpec,
  pushAacEncodeArgs,
  pushBasePackageMaps,
  pushCanonicalMp4StreamLanguageArgs,
  pushChapterCarrierExclusions,
  pushContainerCopyCodecs,
  pushMp4CleanSubtitleArgs,
  pushMp4ConvertibleSubtitleArgs,
  pushMp4MetadataTagsArgs,
  pushPlexMp4VideoTagArgs,
  installedNormalizerVersion,
  pushPreservedVideoTimescaleArgs,
  pushOutputAudioCodecs,
  pushOutputAudioMetadata,
  outputAudioDispositions,
  shiftedInputs,
  sourceAudioSpec,
  sourceStreamSpec,
  sourceVideoTimescale,
  unfilledInputShift,
};
