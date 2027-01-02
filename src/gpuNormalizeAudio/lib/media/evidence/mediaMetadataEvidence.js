"use strict";

const assert = require("node:assert/strict");
const { isOutOfDurationMp4Chapter } = require("../container/mediaIsoCarriers");
const { canonicalMp4Language } = require("../../output/containerPromotionPolicy");
const { secondsToMicros } = require("../../output/movieClockMath");
const { TRANSCODE_EPHEMERAL_SIDE_DATA } = require("./mediaDomainPolicy");

const ONE_MS = { numerator: 1n, denominator: 1000n };
const ZERO_OFFSET = { numerator: 0n, denominator: 1n };

const MKV_MP4_GENERATED_STREAM_TAG = /^(?:creation_time|encoder|handler_name|vendor_id)$/;
// movenc.c mov_write_hdlr_tag writes this fixed name when a track has none. An
// empty source hdlr name carries nothing; a present name must stay exact.
const MOVENC_DEFAULT_HANDLER = { video: "VideoHandler", audio: "SoundHandler", subtitle: "SubtitleHandler" };

// movenc.c mov_write_moov_tag stamps every track with the movie creation_time, so a
// distinct source track time has no MP4 carrier. Only that exact movie value is exempt.
function movencTrackTime(format) {
  const time = format?.tags?.creation_time;
  return String(format?.format_name || "").split(",").includes("mov") && typeof time === "string" ? time : undefined;
}
// Dispositions absent from FFmpeg libavformat/isom.c dash_role_map have no ISO MP4 carrier.
const MP4_UNREPRESENTABLE_DISPOSITIONS = new Set([
  "original", "clean_effects", "lyrics", "karaoke", "non_diegetic",
  "metadata", "dependent", "still_image", "multilayer", "timed_thumbnails",
]);

function isMkvToMp4Promotion(before, after) {
  return String(before?.format?.format_name || "").split(",").includes("matroska")
    && String(after?.format?.format_name || "").split(",").includes("mov");
}

function isMatroskaRemux(before, after) {
  return [before, after].every(format => String(format?.format_name || "").split(",").includes("matroska"));
}

// matroskaenc.c mkv_write_trailer writes every track's end time as its DURATION tag, so a
// remux states its own value. Packet clocks and counts prove the real duration separately.
const MATROSKA_DURATION_TAG = /^\d{2,}:[0-5]\d:[0-5]\d\.\d{9}$/;

function tags(value, generated = [], pattern = null) {
  const result = {};
  for (const [raw, text] of Object.entries(value || {})) {
    const key = raw.toLowerCase();
    if (generated.includes(key) || (pattern && pattern.test(key))) continue;
    if (Object.hasOwn(result, key)) throw Error("Ambiguous metadata tag casing");
    result[key] = String(text);
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

function rational(value, base) {
  if (!/^-?\d+$/.test(String(value)) || !/^\d+\/[1-9]\d*$/.test(base || "")) throw Error("Invalid chapter clock");
  const [numerator, denominator] = base.split("/").map(BigInt);
  return { numerator: BigInt(value) * numerator, denominator };
}

function mediaEndRational(format) {
  const duration = secondsToMicros(format?.duration);
  if (duration === null || duration <= 0n) return null;
  const start = format?.start_time === undefined || format?.start_time === null
    ? 0n
    : secondsToMicros(format.start_time);
  if (start === null) return null;
  return { numerator: start + duration, denominator: 1000000n };
}

function addRational(left, right) {
  const ld = BigInt(left.denominator), rd = BigInt(right.denominator);
  return { numerator: BigInt(left.numerator) * rd + BigInt(right.numerator) * ld, denominator: ld * rd };
}

function compareRational(left, right) {
  const lhs = BigInt(left.numerator) * BigInt(right.denominator);
  const rhs = BigInt(right.numerator) * BigInt(left.denominator);
  return lhs < rhs ? -1 : (lhs > rhs ? 1 : 0);
}

function sameTimeWithin(before, after, offset, toleranceNum, toleranceDen) {
  const diffNum = (after.numerator * before.denominator - before.numerator * after.denominator) * BigInt(offset.denominator)
    - BigInt(offset.numerator) * before.denominator * after.denominator;
  const absDiff = diffNum < 0n ? -diffNum : diffNum;
  const denom = before.denominator * after.denominator * BigInt(offset.denominator);
  return absDiff * toleranceDen <= toleranceNum * denom;
}

function formatRationalSeconds(value) {
  const num = BigInt(value.numerator);
  const den = BigInt(value.denominator);
  if (den <= 0n) return `${num}/${den}`;
  const sign = num < 0n ? "-" : "";
  const abs = num < 0n ? -num : num;
  const whole = abs / den;
  const scaled = ((abs % den) * 1000000n + den / 2n) / den;
  if (scaled >= 1000000n) return `${sign}${whole + 1n}.000000`;
  return `${sign}${whole}.${String(scaled).padStart(6, "0")}`;
}

function verifyMetadataCarriers(before, after, offset, options = {}) {
  // Only muxer-owned provenance/brand fields may regenerate. All custom global tags
  // remain mandatory (preserved in MP4 via -movflags +use_metadata_tags).
  const containerPromotion = Boolean(options.containerPromotion);
  const generated = [
    "encoder", "major_brand", "minor_version", "compatible_brands",
    "gpu_normalize_version", "media_pipeline_version",
  ];
  const expectedGlobal = tags(before.format?.tags, generated);
  const actualGlobal = tags(after.format?.tags, generated);
  if (containerPromotion && typeof expectedGlobal.creation_time === "string") {
    const subSecond = expectedGlobal.creation_time.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d+Z$/);
    if (subSecond && actualGlobal.creation_time === `${subSecond[1]}.000000Z`) {
      expectedGlobal.creation_time = actualGlobal.creation_time;
    }
  }
  assert.deepEqual(actualGlobal, expectedGlobal, "Global metadata changed");
  const rawSource = before.chapters || [], candidate = after.chapters || [];
  if (!Array.isArray(rawSource) || !Array.isArray(candidate)) throw Error("Chapter coverage changed");
  const source = containerPromotion
    ? rawSource.filter(chapter => !isOutOfDurationMp4Chapter(chapter, before))
    : rawSource;
  let candidateChapters = candidate;
  if (containerPromotion && source.length > 0 && candidate.length === source.length + 1) {
    const firstSourceStart = rational(source[0].start, source[0].time_base);
    const preTags = tags(candidate[0].tags);
    const preStart = rational(candidate[0].start, candidate[0].time_base);
    const preEnd = rational(candidate[0].end, candidate[0].time_base);
    if (firstSourceStart.numerator > 0n
        && Object.keys(preTags).every(key => key === "title")
        && (preTags.title ?? "") === ""
        && preStart.numerator === 0n
        && sameTimeWithin(firstSourceStart, preEnd, offset, 1n, 1000n)) {
      candidateChapters = candidate.slice(1);
    }
  }
  if (source.length !== candidateChapters.length) throw Error("Chapter coverage changed");
  const beforeMediaEnd = mediaEndRational(before.format);
  const afterMediaEnd = mediaEndRational(after.format);
  const isMp4Output = String(after.format?.format_name || "").split(",").includes("mov");
  source.forEach((chapter, index) => {
    const actual = candidateChapters[index];
    const beforeChapterTags = tags(chapter.tags);
    const actualChapterTags = tags(actual.tags);
    if (containerPromotion) {
      // ISO MP4 chapter tracks only carry the `title` string, not custom Matroska chapter tags.
      for (const key of Object.keys(beforeChapterTags)) {
        if (key !== "title" && actualChapterTags[key] === undefined) delete beforeChapterTags[key];
      }
      if (beforeChapterTags.title === undefined && actualChapterTags.title !== undefined) {
        beforeChapterTags.title = actualChapterTags.title;
      }
    }
    if (beforeChapterTags.title === "") delete beforeChapterTags.title;
    if (actualChapterTags.title === "") delete actualChapterTags.title;
    assert.deepEqual(actualChapterTags, beforeChapterTags, "Chapter metadata changed");
    for (const key of ["start", "end"]) {
      const beforeTime = rational(chapter[key], chapter.time_base);
      const afterTime = rational(actual[key], actual.time_base);
      const zeroOriginStart = (containerPromotion || (isMp4Output && BigInt(offset.numerator) > 0n))
        && index === 0 && key === "start"
        && beforeTime.numerator === 0n && afterTime.numerator === 0n;
      // ISO MP4 (`movenc.c`) chapter tracks are contiguous timed text samples:
      // each chapter's end becomes the next chapter's start when the source had
      // an inter-chapter gap. Keep all starts and the last chapter's end exact (1ms).
      let bridgedGapEnd = false;
      if (containerPromotion && key === "end" && index + 1 < source.length) {
        const nextStart = rational(source[index + 1].start, source[index + 1].time_base);
        bridgedGapEnd = beforeTime.numerator * nextStart.denominator < nextStart.numerator * beforeTime.denominator
          && sameTimeWithin(nextStart, afterTime, offset, 1n, 1000n);
      }
      // ISO MP4 (`movenc.c` / `mov_read_chpl`) can extend the last chapter's end
      // to the container EOF when the source ended before media EOF, or clamp it
      // down to the container EOF when the source last chapter overran media EOF.
      let extendedTrailingEnd = false;
      let clampedTrailingEnd = false;
      if (containerPromotion && key === "end" && index + 1 === source.length
          && beforeMediaEnd && afterMediaEnd) {
        const chapterStart = rational(chapter.start, chapter.time_base);
        extendedTrailingEnd = compareRational(afterTime, addRational(beforeTime, offset)) > 0
          && compareRational(beforeTime, addRational(beforeMediaEnd, ONE_MS)) <= 0
          && sameTimeWithin(afterMediaEnd, afterTime, ZERO_OFFSET, 1n, 1000n)
          && compareRational(afterMediaEnd, addRational(addRational(beforeMediaEnd, offset), ONE_MS)) <= 0;
        clampedTrailingEnd = compareRational(beforeTime, addRational(beforeMediaEnd, ONE_MS)) > 0
          && compareRational(chapterStart, beforeMediaEnd) < 0
          && sameTimeWithin(afterMediaEnd, afterTime, ZERO_OFFSET, 1n, 1000n)
          && sameTimeWithin(beforeMediaEnd, afterMediaEnd, offset, 1n, 1000n);
      }
      // Allow 1ms chapter tick rounding across Matroska (TimestampScale) and MP4 (movenc) remuxes.
      const matches = zeroOriginStart || bridgedGapEnd || extendedTrailingEnd || clampedTrailingEnd
        || sameTimeWithin(beforeTime, afterTime, offset, 1n, 1000n);
      if (!matches) {
        throw Error(
          `Chapter presentation boundary changed (chapter ${index} ${key}: `
          + `before=${formatRationalSeconds(beforeTime)}s (${beforeTime.numerator}/${beforeTime.denominator}) `
          + `after=${formatRationalSeconds(afterTime)}s (${afterTime.numerator}/${afterTime.denominator}) `
          + `offset=${formatRationalSeconds(offset)}s (${offset.numerator}/${offset.denominator}))`,
        );
      }
    }
  });
  return { status: "pass", chapters: source.length, globalTags: Object.keys(expectedGlobal) };
}

function verifyDisposition(source, candidate, containerPromotion, allowDefaultPromotion = false) {
  if (!containerPromotion && !allowDefaultPromotion) {
    assert.deepEqual(candidate.disposition, source.disposition, "Retained stream disposition changed");
    return;
  }
  const before = source.disposition || {}, after = candidate.disposition || {};
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), "Retained stream disposition changed");
  for (const key of Object.keys(before)) {
    if (after[key] === before[key]) continue;
    if (key === "default" && before[key] === 0 && after[key] === 1) continue;
    if (!containerPromotion) throw Error("Retained stream disposition changed");
    // FFmpeg isom.c dash_role_map couples hearing_impaired<->captions and visual_impaired<->descriptions.
    if (key === "captions" && before.hearing_impaired === 1 && before[key] === 0 && after[key] === 1) continue;
    if (key === "hearing_impaired" && before.captions === 1 && before[key] === 0 && after[key] === 1) continue;
    if (key === "descriptions" && before.visual_impaired === 1 && before[key] === 0 && after[key] === 1) continue;
    if (key === "visual_impaired" && before.descriptions === 1 && before[key] === 0 && after[key] === 1) continue;
    if (MP4_UNREPRESENTABLE_DISPOSITIONS.has(key) && before[key] === 1 && after[key] === 0) continue;
    throw Error("Retained stream disposition changed");
  }
}

function verifyStreamMetadata(source, candidate, transformed = false, options = {}) {
  const containerPromotion = Boolean(options.containerPromotion);
  const generated = transformed ? ["encoder"] : [];
  const pattern = containerPromotion ? MKV_MP4_GENERATED_STREAM_TAG : null;
  const before = tags(source.tags, generated, pattern), after = tags(candidate.tags, generated, pattern);
  // FFmpeg represents an unspecified language either as absent or `und`.
  // ISO MP4 `mdhd` only stores 3-letter ISO-639-2 codes (2-letter/BCP-47 normalized during promotion).
  const filledHandler = MOVENC_DEFAULT_HANDLER[source.codec_type || source.type];
  if (before.handler_name === undefined && filledHandler && after.handler_name === filledHandler) delete after.handler_name;
  const movieTime = movencTrackTime(options.candidateFormat);
  if (movieTime !== undefined && after.creation_time === movieTime) {
    delete before.creation_time;
    delete after.creation_time;
  }
  if (isMatroskaRemux(options.sourceFormat, options.candidateFormat) && MATROSKA_DURATION_TAG.test(after.duration ?? "")) {
    delete before.duration;
    delete after.duration;
  }
  // FFmpeg's mov demuxer projects a QuickTime `tmcd` data track onto the video
  // stream as `tags.timecode`. When preparation explicitly drops that `tmcd`
  // stream (`-write_tmcd 0`), omitting that projected tag is expected.
  if (options.droppedTmcd && (source.codec_type || source.type) === "video" && after.timecode === undefined) {
    delete before.timecode;
  }
  before.language = containerPromotion ? canonicalMp4Language(before.language) : (before.language || "und");
  after.language ||= "und";
  // ISO MP4 (`movenc.c` `mov_write_track_udta_tag`) cannot carry arbitrary Matroska
  // per-stream tags (`title`, `SOURCE_ID`, `BPS-*`, `DURATION-*`, `COMMENT`, etc.).
  // Omission is allowed under containerPromotion, while mutated or fabricated tags still fail.
  if (containerPromotion) {
    for (const key of Object.keys(before)) {
      if (key !== "language" && after[key] === undefined) delete before[key];
    }
  }
  assert.deepEqual(after, before, "Retained stream metadata changed");
  verifyDisposition(source, candidate, containerPromotion, Boolean(options.allowDefaultPromotion));
}

function isSynthesizedAudioServiceSideData(source, candidate, containerPromotion) {
  return Boolean(containerPromotion && source.codec_type === "audio"
    && ["ac3", "eac3"].includes(source.codec_name)
    && !(source.side_data_list || []).length
    && Array.isArray(candidate.side_data_list) && candidate.side_data_list.length > 0
    && candidate.side_data_list.every(item => item?.side_data_type === "Audio Service Type"));
}

function isOmittedDefaultColorRange(source, candidate, containerPromotion) {
  // FFmpeg `movenc.c` omits the MP4 `colr` atom when primaries/transfer/space
  // are all unspecified, turning Matroska's default limited range (`tv`) into
  // absent (`null`, defaulting to `tv` in ISO MP4) on untouched `-c:v copy`.
  return Boolean(containerPromotion && source.codec_type === "video"
    && source.color_range === "tv" && (candidate.color_range ?? null) === null
    && (source.color_space ?? null) === null && (source.color_transfer ?? null) === null && (source.color_primaries ?? null) === null
    && (candidate.color_space ?? null) === null && (candidate.color_transfer ?? null) === null && (candidate.color_primaries ?? null) === null);
}

function isEquivalentInterlacedFieldOrder(source, candidate, containerPromotion) {
  // Matroska stores TFF/BFF as `tb`/`bt`, whereas ISO MP4 `fiel` reports `tt`/`bb`.
  return Boolean(containerPromotion && source.codec_type === "video"
    && ((source.field_order === "tb" && candidate.field_order === "tt")
      || (source.field_order === "bt" && candidate.field_order === "bb")));
}

const MDM_CHROMATICITY_KEYS = new Set([
  "red_x", "red_y", "green_x", "green_y", "blue_x", "blue_y", "white_point_x", "white_point_y",
]);
const MDM_LUMINANCE_KEYS = new Set(["min_luminance", "max_luminance"]);

function quantizeRational(value, scaleDen) {
  const match = String(value ?? "").match(/^(-?\d+)\/([1-9]\d*)$/);
  if (!match) return value;
  const num = BigInt(match[1]), den = BigInt(match[2]);
  const sign = num < 0n ? -1n : 1n;
  const absNum = num < 0n ? -num : num;
  const scaled = sign * ((absNum * scaleDen * 2n + den) / (2n * den));
  return `${scaled}/${scaleDen}`;
}

// Matroska stores Mastering Display Metadata as 32-bit IEEE-754 floats, whereas ISO MP4
// `mdcv` stores SMPTE ST 2086 unsigned fixed-point 1/50000 chromaticity and 1/10000 luminance.
function canonicalSideDataList(list, { containerPromotion = false, stripTranscodeSideData = false } = {}) {
  if (!Array.isArray(list) || list.length === 0) return stripTranscodeSideData ? null : (list ?? null);
  const filtered = stripTranscodeSideData
    ? list.filter(entry => !TRANSCODE_EPHEMERAL_SIDE_DATA.has(entry?.side_data_type))
    : list;
  if (filtered.length === 0) return null;
  const normalized = filtered.map(entry => {
    if (!entry || typeof entry !== "object") return entry;
    const copy = { ...entry };
    if (containerPromotion && copy.side_data_type === "Mastering display metadata") {
      for (const key of Object.keys(copy)) {
        if (MDM_CHROMATICITY_KEYS.has(key)) copy[key] = quantizeRational(copy[key], 50000n);
        else if (MDM_LUMINANCE_KEYS.has(key)) copy[key] = quantizeRational(copy[key], 10000n);
      }
    }
    return Object.fromEntries(Object.entries(copy).sort(([a], [b]) => a.localeCompare(b)));
  });
  return normalized.sort((left, right) => {
    const typeCmp = String(left?.side_data_type || "").localeCompare(String(right?.side_data_type || ""));
    return typeCmp || JSON.stringify(left).localeCompare(JSON.stringify(right));
  });
}

function verifyCopiedStreamProperties(source, candidate, options = {}) {
  const containerPromotion = Boolean(options.containerPromotion);
  const promotedSubtitle = containerPromotion && source.codec_type === "subtitle"
    && ["subrip", "ass"].includes(source.codec_name) && candidate.codec_name === "mov_text";
  const synthesizedAudioSideData = isSynthesizedAudioServiceSideData(source, candidate, containerPromotion);
  const omittedDefaultRange = isOmittedDefaultColorRange(source, candidate, containerPromotion);
  const equivalentFieldOrder = isEquivalentInterlacedFieldOrder(source, candidate, containerPromotion);
  const properties = ["codec_type", ...(promotedSubtitle ? [] : ["codec_name"]), "profile", "width", "height", "pix_fmt", "sample_aspect_ratio",
    ...(equivalentFieldOrder ? [] : ["field_order"]),
    ...(omittedDefaultRange ? [] : ["color_range"]), "color_space", "color_transfer", "color_primaries", "chroma_location",
    ...(synthesizedAudioSideData ? [] : ["side_data_list"]),
    "channels", "channel_layout", "sample_rate", "sample_fmt"];
  const readProp = (stream, key) => (key === "side_data_list"
    ? canonicalSideDataList(stream.side_data_list, { containerPromotion })
    : (stream[key] ?? null));
  assert.deepEqual(properties.map(key => readProp(candidate, key)), properties.map(key => readProp(source, key)),
    "Copied stream native configuration or HDR carrier changed");
}

function verifyPreparedMediaCarriers(source, candidate, streamMaps, offset) {
  const containerPromotion = isMkvToMp4Promotion(source, candidate);
  const outputIsMovie = String(candidate?.format?.format_name || "").split(",").includes("mov");
  const allowDefaultPromotion = containerPromotion || (outputIsMovie && source.streams.length > candidate.streams.length);
  const retainedIndices = new Set(streamMaps.map(map => map.sourceIndex));
  const droppedTmcd = outputIsMovie && source.streams.some(stream =>
    !retainedIndices.has(stream.index)
    && stream.codec_type === "data"
    && String(stream.codec_tag_string || "").trim().toLowerCase() === "tmcd");
  const metadata = verifyMetadataCarriers(source, candidate, offset, { containerPromotion });
  const pairs = streamMaps.map(map => {
    const before = source.streams.find(stream => stream.index === map.sourceIndex);
    const after = candidate.streams.find(stream => stream.index === map.preparedIndex);
    const promotedSubtitle = containerPromotion && before.codec_type === "subtitle"
      && ["subrip", "ass"].includes(before.codec_name) && after.codec_name === "mov_text";
    verifyStreamMetadata(before, after, promotedSubtitle, { containerPromotion, allowDefaultPromotion, droppedTmcd,
      sourceFormat: source.format, candidateFormat: candidate.format });
    verifyCopiedStreamProperties(before, after, { containerPromotion });
    return { map, before, after, promotedSubtitle };
  });
  return { containerPromotion, metadata, pairs };
}

module.exports = {
  canonicalMp4Language,
  canonicalSideDataList,
  isEquivalentInterlacedFieldOrder,
  isMkvToMp4Promotion,
  verifyMetadataCarriers,
  verifyPreparedMediaCarriers,
  verifyStreamMetadata,
  verifyCopiedStreamProperties,
};
