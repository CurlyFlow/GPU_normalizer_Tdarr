"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pushChapterCarrierExclusions, pushMp4CleanSubtitleArgs, pushMp4ConvertibleSubtitleArgs } = require("./output/outputAudioSpecs");
const { movieHeaderTimescale } = require("./output/movieTimescale");
const { withMovie } = require("./media/container/mediaMovieFile");
const { isRegeneratedChapterCarrier } = require("./audio/audioChannelHelpers");
const {
  coarseAudioStartShift,
  isPlexDirectVideoCodec,
  pushCanonicalMp4StreamLanguageArgs,
  pushHevcChromaLocationBsfArgs,
  pushPlexFinalMp4Flags,
  pushPlexMp4VideoTagArgs,
  shiftedInputs,
  sourceVideoTimescale,
} = require("./mp4ContainerPolicy");

function canonicalLanguage(value) {
  const language = String(value || "").toLowerCase();
  if (["de", "ger", "deu"].includes(language)) return "deu";
  if (["en", "eng"].includes(language)) return "eng";
  return language;
}

function selectedSidecars(original, settings, readdir = fs.readdirSync, lstat = fs.lstatSync) {
  const directory = path.dirname(original);
  const basename = path.basename(original, path.extname(original));
  const allowed = settings.languages.map(canonicalLanguage);
  const entries = readdir(directory);
  if (entries.length > 1000) throw new Error("Companion inventory exceeds its bound");
  return entries.sort().flatMap((name) => {
    if (!name.startsWith(`${basename}.`) || !name.toLowerCase().endsWith(".srt")) return [];
    const parts = name.slice(basename.length + 1, -4).toLowerCase().split(".").filter(Boolean);
    const forced = parts.includes("forced");
    if (forced && !settings.includeForced) return [];
    let language = parts.find((part) => ["de", "ger", "deu", "en", "eng"].includes(part));
    if (!language) {
      if (!settings.includeUntagged || !settings.defaultLanguage) return [];
      language = settings.defaultLanguage;
    }
    language = canonicalLanguage(language);
    if (!allowed.includes(language)) return [];
    const file = path.join(directory, name);
    const stat = lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Selected companion is not a regular file");
    return [{ file, language, forced }];
  });
}

function selectedVideoSidecars(original, settings, preparation) {
  const extracted = new Set((preparation?.subtitles || []).map(record => record.file));
  return selectedSidecars(original, settings).filter(sidecar => !extracted.has(sidecar.file));
}

// FFmpeg reads no duration from fragmented mov_text: cues would last 0 ms and later ones
// get lost. The track has no gaps, so the next packet is the end (needs FFmpeg 7.1).
const FRAGMENTED_TEXT_DURATIONS = ["-bsf:s", "setts=duration=if(eq(NEXT_PTS\\,NOPTS)\\,DURATION\\,NEXT_PTS-PTS)"];

function fragmentedTextInput(file) {
  if (!file.ffProbeData.streams.some(stream => stream.codec_name === "mov_text")) return [];
  try { return withMovie(file._id, (_reader, top) => top.some(box => box.type === "moof")) ? FRAGMENTED_TEXT_DURATIONS : []; }
  catch (error) {
    // Not a readable movie. One that is only out of reach must not lose its cues silently.
    if (error.errno || error.code === "EVIDENCE_MOVING") throw error;
    return [];
  }
}

function planVideo(file, settings, sidecars, encoder = { encoder: "hevc_nvenc", outputArgs: [] }, movieTimescale = null) {
  const streams = file.ffProbeData.streams;
  const inputs = [...fragmentedTextInput(file), "-i", file._id, ...sidecars.flatMap((s) => ["-sub_charenc", "UTF-8", "-f", "srt", "-i", s.file])];
  const outputs = ["-map", "0", "-map_metadata", "0", "-map_chapters", "0", "-c", "copy"];
  pushChapterCarrierExclusions(outputs, "mp4", streams);
  let videoIndex = 0;
  for (const stream of streams) {
    if (stream.codec_type !== "video") continue;
    const convertStream = !isPlexDirectVideoCodec(stream.codec_name);
    if (convertStream) {
      outputs.push(`-c:v:${videoIndex}`, encoder.encoder, `-qp:v:${videoIndex}`, String(settings.videoQuality),
        `-preset:v:${videoIndex}`, settings.videoPreset, ...(encoder.outputArgs || []));
      if (stream.time_base === "1/1000") outputs.push(`-fps_mode:v:${videoIndex}`, "passthrough", `-enc_time_base:v:${videoIndex}`, "-1");
      pushHevcChromaLocationBsfArgs(outputs, stream, videoIndex);
    }
    pushPlexMp4VideoTagArgs(outputs, videoIndex, convertStream ? "hevc" : stream.codec_name);
    videoIndex += 1;
  }
  const videoScale = sourceVideoTimescale(streams);
  if (videoScale) outputs.push("-video_track_timescale", videoScale);
  const retainedStreams = streams.filter(stream => !isRegeneratedChapterCarrier("mp4", stream));
  pushCanonicalMp4StreamLanguageArgs(outputs, retainedStreams);
  const retainedSubCount = pushMp4ConvertibleSubtitleArgs(outputs, streams);
  pushMp4CleanSubtitleArgs(outputs, "mp4", streams);
  if (sidecars.length) {
    sidecars.forEach((sidecar, index) => {
      const outputIndex = retainedSubCount + index;
      outputs.push("-map", `${index + 1}:0`, `-c:s:${outputIndex}`, "mov_text",
        `-time_base:s:${outputIndex}`, "1/1000",
        `-metadata:s:s:${outputIndex}`, `language=${sidecar.language}`,
        `-metadata:s:s:${outputIndex}`, `title=${sidecar.language}${sidecar.forced ? " forced" : ""}`,
        `-disposition:s:${outputIndex}`, sidecar.forced ? "forced" : "0");
    });
  }
  outputs.push("-ignore_unknown", "-max_muxing_queue_size", "99999");
  pushPlexFinalMp4Flags(outputs);
  if (movieTimescale !== null && movieTimescale > 0n && movieTimescale <= 2147483647n) {
    outputs.push("-movie_timescale", String(movieTimescale));
  }
  const shift = coarseAudioStartShift(streams, file.ffProbeData?.format?.start_time);
  return { inputs: shiftedInputs(inputs, shift), outputs, container: "mp4", carrierSource: file._id,
    label: "Preparing final video container and subtitle tracks" };
}

function preservedMovieTimescale(file) {
  try { return movieHeaderTimescale(file); } catch { return null; }
}

async function processVideo(args, settings, runtime, runPhase) {
  const sidecars = selectedVideoSidecars(args.originalLibraryFile._id, settings.sidecars,
    args.variables.mediaPipelinePreparationPlan);
  const convert = args.inputFileObj.ffProbeData.streams.some((s) => s.codec_type === "video" && !isPlexDirectVideoCodec(s.codec_name));
  const encoder = convert ? await runtime.encoder(args) : undefined;
  const executeVerified = async (working, companions, selectedEncoder, resource) => await runPhase(resource, async () => {
    const scale = preservedMovieTimescale(working.inputFileObj._id);
    const result = await runtime.execute(working, planVideo(working.inputFileObj, settings, companions, selectedEncoder, scale));
    return await runtime.verifyVideo(working, result, settings, companions, selectedEncoder);
  });
  const finished = await executeVerified(args, [], encoder, convert ? "nvenc" : "cpu");
  if (!sidecars.length) return finished;
  try {
    return await executeVerified({ ...args, inputFileObj: finished }, sidecars, undefined, "cpu");
  } catch (error) {
    if (error.code === "PIPELINE_CANCELLED" || error.preserveMediaEvidence === true) throw error;
    const retained = await runPhase("cpu", () => runtime.probe(finished._id, finished));
    args.variables = { ...args.variables, gpuNormalizeAudioWarnings: [
      ...(args.variables.gpuNormalizeAudioWarnings || []), "subtitleEmbeddingFailed",
    ] };
    args.jobLog("Optional subtitle embedding failed; verified previous video output retained. Companion files remain in the package.");
    return retained;
  }
}

module.exports = { planVideo, processVideo, selectedSidecars, selectedVideoSidecars };
