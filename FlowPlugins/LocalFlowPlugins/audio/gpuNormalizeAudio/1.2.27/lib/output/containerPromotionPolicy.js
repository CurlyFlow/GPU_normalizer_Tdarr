"use strict";

const { pluginRoot } = require("../pluginPaths");
const { installedArtifactVersion } = require("../common");
const {
  isMp4Container,
  isRegeneratedChapterCarrier,
} = require("../audio/audioChannelHelpers");
const {
  isMovieContainer,
  microsToSeconds,
  secondsToMicros,
} = require("./movieClockMath");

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

// Shift MKV inputs uniformly when any retained stream remains negative AFTER
// FFmpeg's automatic `-format.start_time` rebase (e.g. negative-start TrueHD
// or audio starting before format.start_time). Returns only the exact shortfall
// needed so every post-rebase stream starts >= 0 (never double-shifting when
// format.start_time already covers the earliest stream).
function mkvNegativeStartShift(streams, formatStartTime) {
  const originMicros = formatStartTime != null ? secondsToMicros(formatStartTime) : null;
  if (originMicros === null) return null;
  const origin = originMicros;
  let neededNum = 0n;
  let neededDen = 1n;
  let g = 1000n;
  const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
  for (const stream of streams || []) {
    const type = stream?.codec_type || stream?.type;
    if (!["video", "audio", "subtitle"].includes(type)) continue;
    const rawPts = String(stream?.start_pts ?? "");
    const base = String(stream?.time_base || "").match(/^1\/([1-9]\d{0,9})$/);
    if (base && /^-?\d+$/.test(rawPts)) {
      const startPts = BigInt(rawPts);
      const scale = BigInt(base[1]);
      // postRebase = startPts / scale - origin / 1_000_000
      const postNum = startPts * 1000000n - origin * scale;
      if (postNum < 0n) {
        const shortNum = -postNum;
        const shortDen = 1000000n * scale;
        if (shortNum * neededDen > neededNum * shortDen) {
          neededNum = shortNum;
          neededDen = shortDen;
        }
      }
    }
    if (type === "video" && base) {
      g = gcd(g, BigInt(base[1]));
    } else if (type === "audio") {
      const rate = Number(stream?.sample_rate);
      if (Number.isSafeInteger(rate) && rate > 0) g = gcd(g, BigInt(rate));
    }
  }
  if (neededNum <= 0n) return null;
  const k = (neededNum * g + neededDen - 1n) / neededDen;
  if (k > 10n * g) return null;
  const shiftMicros = k * (1000000n / g);
  const shift = microsToSeconds(shiftMicros);
  let ticksPerSecond = null;
  const starts = [];
  for (const stream of streams || []) {
    if ((stream.codec_type || stream.type) !== "audio") continue;
    const base = String(stream.time_base || "").match(/^1\/([1-9]\d{0,6})$/);
    const rate = Number(stream.sample_rate);
    if (!base || !/^-?\d+$/.test(String(stream.start_pts ?? "")) || !(rate > Number(base[1]))) continue;
    const scale = BigInt(base[1]);
    if (ticksPerSecond !== null && ticksPerSecond !== scale) return shift;
    ticksPerSecond = scale;
    const originScaled = origin * scale;
    if (originScaled % 1000000n !== 0n || 1000000n % scale !== 0n) return shift;
    starts.push(BigInt(stream.start_pts) - originScaled / 1000000n);
  }
  if (ticksPerSecond === null) return shift;
  const tickMicros = 1000000n / ticksPerSecond;
  if (shiftMicros % tickMicros !== 0n) return shift;
  const baseTicks = shiftMicros / tickMicros;
  for (let extra = 0n; extra <= 8n; extra += 1n) {
    const total = baseTicks + extra;
    if (starts.every((start) => start + total !== 1n && start + total !== -1n)) {
      return microsToSeconds(total * tickMicros);
    }
  }
  return shift;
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

function installedNormalizerVersion() {
  return installedArtifactVersion(pluginRoot);
}

function pushMp4MetadataTagsArgs(args, container) {
  const normalized = String(container || "").toLowerCase();
  if (isMovieContainer(normalized)) {
    args.push("-movflags", "+use_metadata_tags", "-write_tmcd", "0");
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
  const videoScale = sourceVideoTimescale(videos);
  if (videoScale && videos.every((stream) => stream.time_base === `1/${videoScale}`)) {
    args.push("-video_track_timescale", videoScale);
  }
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
  const shift = mkvNegativeStartShift(retainedStreams, formatStartTime)
    ?? coarseAudioStartShift(retainedStreams, formatStartTime);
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

module.exports = {
  MP4_CONVERTIBLE_SUBTITLE_CODECS,
  MP4_COPYABLE_AUDIO,
  MP4_COPYABLE_SUBS,
  MP4_COPYABLE_VIDEO,
  buildMkvToMp4PromotionArgs,
  canPromoteMkvToMp4,
  canonicalMp4Language,
  coarseAudioStartShift,
  installedNormalizerVersion,
  isEmbeddedTextSubtitle,
  mkvNegativeStartShift,
  pushCanonicalMp4StreamLanguageArgs,
  pushChapterCarrierExclusions,
  pushMp4CleanSubtitleArgs,
  pushMp4ConvertibleSubtitleArgs,
  pushMp4MetadataTagsArgs,
  pushPlexMp4VideoTagArgs,
  pushPreservedVideoTimescaleArgs,
  shiftedInputs,
  sourceVideoTimescale,
  unfilledInputShift,
};
