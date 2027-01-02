"use strict";

const assert = require("node:assert/strict");
const { inspectStreams, inspectMedia } = require("../media/evidence/mediaSourceProbe");
const { framehash, videoCopyMode } = require("../media/evidence/mediaFrameEvidence");
const { copiedVideoShift, transformedPacketShift } = require("../media/clock/mediaClockEvidence");
const { promotedVideoPackets } = require("../media/container/mediaVideoPresentation");
const { verifyMappedAudioClocks, equivalentHevcExtradata, createEvidenceCache, prewarmClockEvidence } = require("../media/clock/mediaClockVerification");
const { verifyCopiedAudio } = require("../media/audio/mediaCopiedAudio");
const { fileDigest } = require("../media/evidence/mediaEvidenceFiles");
const {
  canonicalSideDataList,
  isEquivalentInterlacedFieldOrder,
  isMkvToMp4Promotion,
  verifyMetadataCarriers,
} = require("../media/evidence/mediaMetadataEvidence");
const { classifyVideoSideData, stripRegeneratedChapterCarrier } = require("../media/evidence/mediaDomainPolicy");
const { preserveVideoAudio } = require("./pipelineVideoAudio");
const { shouldConvertVideoStream } = require("./mp4ContainerPolicy");

function videoProperties(stream, normalizedRange = false, containerPromotion = false, { skipFieldOrder = false } = {}) {
  return ["width", "height", "pix_fmt", "sample_aspect_ratio", "field_order", "color_range", "color_space",
    "color_transfer", "color_primaries", "chroma_location", "side_data_list"].map(key => {
    if (key === "side_data_list") {
      return [key, canonicalSideDataList(stream.side_data_list, { containerPromotion, stripTranscodeSideData: normalizedRange })];
    }
    if (key === "field_order" && skipFieldOrder) return [key, null];
    const value = stream[key] ?? null;
    if (normalizedRange) {
      if (key === "sample_aspect_ratio" && value === "1:1") return [key, null];
      if (key === "field_order" && value === "unknown") return [key, null];
      if (value === null) {
        if (key === "color_range") return [key, "tv"];
        // H.265 Annex E specifies chroma_loc_info_present_flag == 0 as `left` (type 0);
        // hevc_nvenc omits this flag on 4:2:0 `left` sources.
        if (key === "chroma_location") return [key, "left"];
      }
    }
    return [key, value];
  });
}

function sameOffset(left, right) {
  return left.numerator * right.denominator === right.numerator * left.denominator;
}

function verifyEncodedAudioBytes(sourceLines, candidateLines) {
  const bytesOf = (lines) => {
    const packets = [];
    for (const line of lines) {
      if (!line || line.startsWith("#")) continue;
      const fields = line.split(",").map(f => f.trim());
      packets.push(`${fields[4]}:${fields[5]}`);
    }
    return packets;
  };
  const before = bytesOf(sourceLines), after = bytesOf(candidateLines);
  assert.ok(before.length > 0 && after.length > 0, "Missing encoded audio packets");
  // FFmpeg `-c:a copy` on edit-list MP4s can drop 1-2 boundary priming/padding
  // packets, which `preserveVideoAudio` restores from `sourceFile`. Still reject
  // any re-encoded, corrupted or truncated audio whose packets are not a
  // bit-identical contiguous slice of the untouched source packets.
  const trim = before.length - after.length;
  assert.ok(trim >= 0 && trim <= 2, `Encoded audio packet count changed (${after.length} !== ${before.length})`);
  for (let shift = 0; shift <= trim; shift++) {
    let matched = true;
    for (let index = 0; index < after.length; index++) {
      if (after[index] !== before[index + shift]) { matched = false; break; }
    }
    if (matched) return;
  }
  assert.fail("Encoded audio packet payload changed");
}

async function verifyVideoStage(request, directory, tools, { initialDigests = null } = {}) {
  const source = inspectStreams(request.sourceFile, tools.ffprobe), candidate = inspectStreams(request.candidateFile, tools.ffprobe);
  const sourceVideo = source.filter(stream => stream.type === "video"), candidateVideo = candidate.filter(stream => stream.type === "video");
  const sourceAudio = source.filter(stream => stream.type === "audio"), candidateAudio = candidate.filter(stream => stream.type === "audio");
  const sourceSubtitles = source.filter(stream => stream.type === "subtitle"), candidateSubtitles = candidate.filter(stream => stream.type === "subtitle");
  if (!sourceVideo.length || candidateVideo.length !== sourceVideo.length) throw Error("Video stage frame coverage changed");
  if (candidateAudio.length !== sourceAudio.length) throw Error("Video stage audio stream count changed");
  if (candidateSubtitles.length !== sourceSubtitles.length + request.sidecars.length) throw Error("Video stage subtitle stream count changed");
  const beforeMedia = inspectMedia(request.sourceFile, tools.ffprobe);
  const candidateMedia = inspectMedia(request.candidateFile, tools.ffprobe);
  const containerPromotion = isMkvToMp4Promotion(beforeMedia, candidateMedia);
  const converted = sourceVideo.some(stream => shouldConvertVideoStream(stream));
  if (converted !== (request.encoder !== null)) throw Error("Executed video encoder does not match source codecs");
  const audioMap = sourceAudio.map((stream, index) => ({ id: `video-a${index}`,
    sourceIndex: index, candidateIndex: index, channels: Number(stream.channels), rate: Number(stream.sample_rate), sampleBytes: 8, compareSamples: true }));
  const evidenceCache = createEvidenceCache(directory);
  try {
    const extraFramehashes = sourceAudio.flatMap((_, index) => [
      { file: request.sourceFile, selector: `0:a:${index}`, codec: "copy" },
      { file: request.candidateFile, selector: `0:a:${index}`, codec: "copy" },
    ]);
    await prewarmClockEvidence({
      sourceFile: request.sourceFile, candidateFile: request.candidateFile,
      sourceStreams: source, candidateStreams: candidate, audioMap,
      ffmpegPath: tools.ffmpeg, ffprobePath: tools.ffprobe, directory,
    }, evidenceCache, extraFramehashes);
    let offset = null;
    const videos = sourceVideo.map((stream, index) => {
      const actual = candidateVideo[index];
      const transcoded = shouldConvertVideoStream(stream);
      if (transcoded) {
        const { sacred, unknown } = classifyVideoSideData(stream.side_data_list);
        const hdrTransfer = ["smpte2084", "arib-std-b67"].includes(stream.color_transfer);
        if (hdrTransfer || sacred.length > 0 || unknown.length > 0) {
          const detail = [...(hdrTransfer ? [stream.color_transfer] : []), ...sacred, ...unknown].join(", ");
          throw Error("HDR/side-data video conversion lacks an independently admitted carrier transform"
            + (detail ? `: ${detail}` : ""));
        }
      }
      const skipFieldOrder = !transcoded && isEquivalentInterlacedFieldOrder(stream, actual, containerPromotion);
      assert.deepEqual(videoProperties(actual, transcoded, containerPromotion, { skipFieldOrder }),
        videoProperties(stream, transcoded, containerPromotion, { skipFieldOrder }), "Video native pixels, geometry, color or HDR metadata changed");
      const expectedCodec = transcoded ? "hevc" : stream.codec_name;
      if (actual.codec_name !== expectedCodec) throw Error("Video stage did not produce the intended target codec");
      const sourcePackets = framehash(request.sourceFile, `0:v:${index}`, videoCopyMode(request.sourceFile, stream), tools.ffmpeg, directory, null, evidenceCache);
      const candidatePackets = framehash(request.candidateFile, `0:v:${index}`, videoCopyMode(request.candidateFile, actual), tools.ffmpeg, directory, null, evidenceCache);
      const hevcCopy = !transcoded && stream.codec_name === "hevc" && actual.codec_name === "hevc";
      const packets = transcoded ? null : promotedVideoPackets(request.sourceFile, request.candidateFile,
        index, index, sourcePackets, candidatePackets);
      const shift = transcoded
        ? transformedPacketShift(sourcePackets, candidatePackets)
        : copiedVideoShift(packets.source, packets.output,
          hevcCopy ? { allowEquivalentExtradata: () => equivalentHevcExtradata(request.sourceFile, index, request.candidateFile, index, tools.ffprobe) } : {});
      if (offset && !sameOffset(offset, shift)) throw Error("Video streams have independent timeline shifts");
      offset = shift;
      return { index, status: "pass", kind: transcoded ? "hevc_nvenc" : "copy" };
    });
    const referencePackets = stripRegeneratedChapterCarrier(candidateMedia, candidate).streams.map((_, index) => ({ index, status: "pass" }));
    sourceAudio.forEach((_, index) => {
      verifyEncodedAudioBytes(
        framehash(request.sourceFile, `0:a:${index}`, "copy", tools.ffmpeg, directory, null, evidenceCache),
        framehash(request.candidateFile, `0:a:${index}`, "copy", tools.ffmpeg, directory, null, evidenceCache),
      );
    });
    const preserved = preserveVideoAudio(request, source, candidate, audioMap, offset, directory, tools, evidenceCache);
    const spec = { sourceFile: request.sourceFile, candidateFile: preserved.output, sourceStreams: source,
      candidateStreams: preserved.output === request.candidateFile ? candidate : inspectStreams(preserved.output, tools.ffprobe),
      audioMap, ffmpegPath: tools.ffmpeg, ffprobePath: tools.ffprobe, directory, evidenceCache };
    const clock = verifyMappedAudioClocks(spec, offset);
    const copiedAudio = await verifyCopiedAudio({ ...spec, allowPacketCopyFastPath: true });
    const errors = [...clock.errors, ...copiedAudio.flatMap(item => item.errors)];
    const afterMedia = inspectMedia(preserved.output, tools.ffprobe);
    const metadata = verifyMetadataCarriers(beforeMedia, afterMedia,
      { numerator: String(offset.numerator), denominator: String(offset.denominator) },
      { containerPromotion: isMkvToMp4Promotion(beforeMedia, afterMedia) });
    const outputIdentity = preserved.transport?.output?.identity
      || initialDigests?.get(preserved.output)
      || fileDigest(preserved.output);
    return { reference: null, referencePackets, videos,
      commonOffset: { numerator: String(offset.numerator), denominator: String(offset.denominator) },
      audio: clock.audio, audioWindows: preserved.windows, copiedAudio, metadata, errors, output: { file: preserved.output, identity: outputIdentity },
      transport: preserved.transport };
  } finally {
    evidenceCache.dispose();
  }
}

module.exports = { verifyVideoStage };
