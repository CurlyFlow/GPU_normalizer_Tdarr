"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isMovieContainer } = require("./outputAudioSpecs");
const { fileExists } = require("../media/evidence/mediaDigestCore");
const { mediaTools } = require("../media/evidence/mediaTools");
const { decoderIdentity } = require("../media/evidence/mediaEvidenceTools");
const { inspectMedia, unexpectedMediaDiagnostics } = require("../media/evidence/mediaSourceProbe");
const { probeAudioTimeline } = require("../media/audio/mediaNativeAudioClock");
const { repeatRead } = require("../ownedProcessLifetime");

function nativeTimestamp(value) {
  if (value <= -(1n << 63n) || value > (1n << 63n) - 1n) throw Error("MKV input clock exceeds native timestamp bounds");
  return value;
}

function roundNearInf(value, denominator) {
  return value < 0n ? -((-value + denominator / 2n) / denominator) : (value + denominator / 2n) / denominator;
}

function firstAudioPacketPts(ffprobeExec, file) {
  const result = repeatRead(() => spawnSync(ffprobeExec, [
    "-v", "error",
    "-select_streams", "a:0",
    "-read_intervals", "%+#1",
    "-show_entries", "packet=pts",
    "-of", "default=nw=1:nk=1",
    file,
  ], { encoding: "utf8", timeout: 30000, maxBuffer: 4096 }));
  if (result.error) throw result.error;
  if (result.status !== 0 || unexpectedMediaDiagnostics(result.stderr)) throw Error("MKV input packet inspection incomplete");
  const text = String(result.stdout || "").trim();
  if (text.length > 20 || !/^-?(0|[1-9]\d*)$/.test(text)) throw Error("MKV input packet PTS is missing or ambiguous");
  return nativeTimestamp(BigInt(text));
}

function normalizedInputOffset(sourceStart, packetPts, timeBase) {
  if (typeof sourceStart?.numerator !== "bigint" || typeof sourceStart?.denominator !== "bigint"
      || sourceStart.denominator <= 0n) throw Error("MKV source native start is unavailable");
  const match = typeof timeBase === "string" && timeBase.length <= 21 && /^([1-9]\d*)\/([1-9]\d*)$/.exec(timeBase);
  if (!match) throw Error("MKV normalized input time base is unavailable");
  const numerator = BigInt(match[1]), denominator = BigInt(match[2]);
  if (numerator > 2147483647n || denominator > 2147483647n) throw Error("MKV normalized input time base exceeds native bounds");
  const delta = sourceStart.numerator * denominator - packetPts * numerator * sourceStart.denominator;
  const micros = nativeTimestamp(roundNearInf(delta * 1000000n, sourceStart.denominator * denominator));
  // FFmpeg rescales the microsecond input offset into packet ticks before the
  // Matroska mux rescales packets to 1ms. Admit only an exact final source start.
  const shift = nativeTimestamp(roundNearInf(micros * denominator, 1000000n * numerator));
  const shiftedPts = nativeTimestamp(packetPts + shift);
  const projectedMs = nativeTimestamp(roundNearInf(shiftedPts * numerator * 1000n, denominator));
  if (projectedMs * sourceStart.denominator !== sourceStart.numerator * 1000n) {
    throw Error("MKV source start is not representable through native input and mux time bases");
  }
  const absolute = micros < 0n ? -micros : micros;
  return `${micros < 0n ? "-" : ""}${absolute / 1000000n}.${String(absolute % 1000000n).padStart(6, "0")}`;
}

function computeMkvNormalizedInputOffsets({ args, container, inputFile, audioSpecs = [] }) {
  const offsets = new Map();
  if (!inputFile || isMovieContainer(container) || !fileExists(inputFile)) return offsets;
  const normalizedSpecs = (audioSpecs || []).filter((spec) => spec.kind === "normalizedFile");
  if (!normalizedSpecs.length) return offsets;

  const tools = mediaTools(args);
  const prober = decoderIdentity(tools.ffprobe);
  const ffprobeExec = (prober.native || prober).executable;
  const sourceInfo = inspectMedia(inputFile, ffprobeExec);
  const formatNames = String(sourceInfo.format?.format_name || "").split(",");
  if (!formatNames.includes("matroska") && !formatNames.includes("webm")) return offsets;
  if (!["mkv", "matroska", "mka", "webm"].includes(String(container).replace(/^\./, "").toLowerCase())) {
    throw Error("MKV input alignment requires an observed Matroska output time base");
  }

  const sourceAudio = sourceInfo.streams.filter((stream) => stream.codec_type === "audio").map(stream => ({ ...stream, type: "audio" }));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gpu-mkv-offsets-"));
  try {
    const sourceStartByIndex = new Map();
    for (const spec of normalizedSpecs) {
      const file = spec.plan?.normalizedAudio;
      if (typeof file !== "string" || !file || !fileExists(file)) throw Error("MKV normalized input is unavailable");
      const sourceIdx = spec.plan.sourceAudioIdx;
      if (!Number.isSafeInteger(sourceIdx) || sourceIdx < 0 || !sourceAudio[sourceIdx]) throw Error("MKV source audio ordinal is unavailable");
      if (!sourceStartByIndex.has(sourceIdx)) {
        const timeline = probeAudioTimeline(inputFile, sourceIdx, sourceAudio[sourceIdx], ffprobeExec, tmpDir, null);
        sourceStartByIndex.set(sourceIdx, timeline.segments?.[0]?.start);
      }
      const candidate = inspectMedia(file, ffprobeExec).streams.find(stream => stream.codec_type === "audio");
      if (candidate?.codec_name !== "aac") throw Error("MKV normalized input requires observed AAC packets");
      const offset = normalizedInputOffset(sourceStartByIndex.get(sourceIdx), firstAudioPacketPts(ffprobeExec, file), candidate.time_base);
      if (offsets.has(file) && offsets.get(file) !== offset) throw Error("MKV normalized input has conflicting source clocks");
      // A zero offset still owns -copyts; absence would independently rebase inputs.
      offsets.set(file, offset);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return offsets;
}

module.exports = {
  computeMkvNormalizedInputOffsets,
};
