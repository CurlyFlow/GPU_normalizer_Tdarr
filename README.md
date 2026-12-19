# GPU Normalize Audio for Tdarr

[![Latest Release](https://img.shields.io/badge/release-v1.2.14-blue)](release-notes/1.2.14.md)
[![CPU Parity](https://img.shields.io/badge/CPU%20parity-100%25%20exact-brightgreen)](#performance)
[![Speed vs CPU](https://img.shields.io/badge/10--60min%20speed-5.1--5.7x%20vs%20CPU-brightgreen)](#performance)

> [!WARNING]
> **USE AT YOUR OWN RISK · WIP** — *It might burn your house ;-)*

A Tdarr FlowPlugin that moves FFmpeg `loudnorm`-style audio normalization onto CUDA GPUs while matching Tdarr's CPU-only `Normalize Audio` output **sample-for-sample (`100%` decoded parity)** — plus an optional companion **Media Pipeline Helper** (`prepare` / `finish`) for full 3-node media integrity, HEVC encoding, subtitle handling, and Radarr/Sonarr publication.

- **Exact CPU parity first:** Verified against Tdarr CPU `Normalize Audio` (`energy_similarity=1.000000000`, `rms_diff=0`) across long 5.1 + generated stereo jobs and codec smokes (AAC, MP3, AC3, E-AC-3, DTS, multi-audio).
- **Fast on long media:** `5.1x`–`5.7x` faster than CPU (`37%`–`38%` faster than `1.2.8`) using streaming two-pass `gpuSourcePort` — no giant raw PCM temp files.
- **Full stream preservation:** Normalizes selected audio streams (or all streams) while preserving video, subtitles, chapters, metadata, attachments, data streams, and zero-tolerance ISO MP4/MOV timing clocks.
- **Standalone or 3-node pipeline:** Run **GPU Normalize Audio** on its own in any Tdarr Flow, or wrap it with **Media Pipeline Helper** (`prepare` → `GPU Normalize Audio` → `finish`) for admission, cleanup, HEVC video, original-relative integrity verification, and Arr handoff.

---

## Performance

Tested on **i9-9900K @ 5 GHz (fresh CPU reference)** vs. **NVIDIA GTX 1050 Ti (GPU `1.2.13`)** using a 5.1 source with no existing stereo track (combined workload = normalized original 5.1 + generated normalized 2-channel fallback, both verified against Tdarr CPU `Normalize Audio`).

`Speed vs CPU` is measured `SRC_CPU / GPU` wall time: above `1.0x` is faster than CPU, below `1.0x` is slower. Short smoke clips are used for parity checks only and are excluded here.

![GPU Normalize Audio Performance vs Tdarr CPU Reference](pictures/performance.svg)

| Length | CPU Reference | GPU `1.2.13` | Speed vs CPU | vs `1.2.8` | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| **60 min** | `1402.7s` | **`247.8s`** | **`5.660x`** | `-38.0%` | 466% faster (`-43.2%` vs `1.2.12`) · 5.1 & +2ch parity passed |
| **30 min** | `715.2s` | **`127.2s`** | **`5.624x`** | `-37.3%` | 462% faster (`-23.2%` vs `1.2.12`) · 5.1 & +2ch parity passed |
| **10 min** | `230.5s` | **`45.1s`** | **`5.111x`** | `-36.6%` | 411% faster (`-10.2%` vs `1.2.12`) · 5.1 & +2ch parity passed |

<details>
<summary>Per-stream breakdown (Original 5.1 vs. Generated 2ch)</summary>

| Length | Stream | CPU Reference | GPU `1.2.13` | Speed vs CPU | Result |
| --- | --- | ---: | ---: | ---: | --- |
| 60 min | Original 5.1 | `1103.4s` | `230.6s` | `4.785x` | 379% faster · 5.1 parity passed |
| 60 min | Generated 2ch | `299.2s` | `230.2s` | `1.300x` | 30% faster · +2ch parity passed |
| 30 min | Original 5.1 | `565.5s` | `117.8s` | `4.799x` | 380% faster · 5.1 parity passed |
| 30 min | Generated 2ch | `149.7s` | `116.8s` | `1.282x` | 28% faster · +2ch parity passed |
| 10 min | Original 5.1 | `181.2s` | `41.5s` | `4.372x` | 337% faster · 5.1 parity passed |
| 10 min | Generated 2ch | `49.3s` | `40.3s` | `1.224x` | 22% faster · +2ch parity passed |

</details>

**What's new in `1.2.14`:** One flow per media kind: `Media prepare` sends files of libraries without a Tdarr output folder (archives) to **Output 4** for in-place normalization and **Replace Original File**, so no separate archive flow is needed. Original cleanup is on by default once Media finish has an Arr connection, works with stock downloaders and differing Arr/Tdarr mount paths, and frees the retention budget within a time limit per job. Fixes for DTS and other non-AAC audio in `mp4a`, mergerfs/FUSE file identities, irregular stored AAC timing, long fragmented MP4 edits, Matroska 1 ms audio starts and overlapping SRT subtitles. Normalization speed is unchanged from `1.2.13` (benchmarks below). See [release-notes/1.2.14.md](release-notes/1.2.14.md).

---

## Flow Topologies

### 1. Standalone Normalizer Flow

Drop **GPU Normalize Audio** directly into any Tdarr Flow and connect **Output 1** to **Replace Original File** (or any downstream step of your choice). `GPU Normalize Audio` never overwrites or deletes files on its own.

![Tdarr Standalone Flow: Input File -> GPU Normalize Audio -> Replace Original File](pictures/tdarr-flow-standalone.png)

### 2. Full 3-Node Integrity Pipeline (Optional, with Media Pipeline Helper)

Wrap **GPU Normalize Audio** with **Media Pipeline Helper** (`phase = prepare` before audio, `phase = finish` after both audio outputs). Connect `prepare` **Output 3** directly to `finish` to resume verified checkpoints without re-normalizing or re-encoding. Do **not** add *Replace Original File* after `finish` — `Media Pipeline Helper (Finish)` handles verified atomic publication into `Completed Directory` and optional Radarr/Sonarr handoff directly.

![Tdarr 3-Node Pipeline Flow: Prepare -> GPU Normalize Audio -> Finish](pictures/tdarr-flow-3node.png)

---

## Install & Update

### 1-Command Install / Update (Recommended)

Run on your Tdarr host against your `server/Tdarr/Plugins` directory — the same command installs and updates safely into `LocalFlowPlugins` (never wiped by Tdarr's *Update Community Plugins*):

Stop Tdarr before replacing a version used by active jobs. The installer requires Linux atomic-rename support, bounds downloads and archive expansion, validates available release manifests, and preserves executable permissions. Verification failures trigger rollback; uncertain recovery retains the old directory and reports its path. Unsupported filesystems refuse without deleting the installation.

```bash
curl -fsSL https://raw.githubusercontent.com/CurlyFlow/GPU_normalizer_Tdarr/main/install.sh \
  | bash -s -- /path/to/tdarr/server/Tdarr/Plugins
```

*(Tip: add `--channel latest` before the path if you want a single `latest` folder so existing Flows automatically pick up updates without re-selecting the node version.)*

### Manual Install

1. Download `GPU_normalize_audio_tdarr-1.2.14.zip` from GitHub Releases.
2. Extract it into your Tdarr plugins directory **keeping the version folder** (do not flatten):

   ```text
   FlowPlugins/LocalFlowPlugins/audio/gpuNormalizeAudio/1.2.14/index.js
   ```
3. In Tdarr WebUI click **Sync Plugins** (or restart Tdarr Server/Node) and select **GPU Normalize Audio** under **Local** Flow Plugins.
4. *(Optional 3-Node Pipeline)* The installer above installs **GPU Normalize Audio** only. **Media Pipeline Helper** requires a separate, matching package under `FlowPlugins/LocalFlowPlugins/video/mediaPipelineHelper/<version>/`. The [helper source](src/mediaPipelineHelper/) alone cannot run as a plugin. Its package includes a generated `index.js`, shared JavaScript modules and the runtime lock and mux tools. Use matching packages on the server and every node.

> [!TIP]
> **Docker CUDA library path:** If CUDA loading fails with `libcuda.so.1: file too short` (or resolves the wrong driver library), set this on your Tdarr container:
> ```bash
> -e LD_LIBRARY_PATH=/usr/lib64:/usr/lib/x86_64-linux-gnu
> ```

---

## GPU Normalize Audio — UI & Settings

![GPU Normalize Audio Plugin Settings in Tdarr](pictures/tdarr-gpu-normalize-audio-ui.png)

| Setting | Default | Description |
| --- | --- | --- |
| `Debug Logging` | `false` | Enables verbose FFmpeg/runtime logs for troubleshooting. |
| `Track Order` | `eng, en` | Comma-separated language priority for track ordering and generated stereo selection (unlisted languages keep source order). |
| `Normalize ONLY Languages` | `eng, en` | Comma-separated language filter. Clear or enter `all` / `*` to normalize every audio stream. |
| `Remove Other Languages` | `false` | Off (default) copies audio streams outside `Normalize ONLY Languages` unchanged. Enable to delete unselected languages. |
| `Fallback To Undetected Audio` | `true` | Keeps undetected-language (`und`) streams when no selected language exists instead of routing to Output 2. |
| `Add Generated 2-Channel Track` | `true` | Adds normalized generated stereo track(s) according to the 2-channel scope. |
| `Only Generate 2-Channel For First Language` | `true` | Generates stereo only for the first `Track Order` language (preferring 5.1 over 7.1). Disable to generate for every non-stereo stream/language. |
| `Max Concurrent CPU Tasks` | `1` | Host-wide CPU concurrency limit across running jobs and plugins for muxing, copy-only runs, and verification (`0` disables the guard). |
| `Max Concurrent GPU Tasks` | `1` | Host-wide GPU concurrency limit across running jobs and plugins (`0` disables the guard). |
| `Audio Bitrate` | `192k` | Target AAC audio bitrate (release parity and speed are validated at `192k`). |
| `Prepare Audio For MP4` | `false` | Converts retained MP4-incompatible audio codecs to AAC inside this plugin when a later flow step remuxes to MP4 (keeps container, video, and already-compatible audio unchanged). |
| `Integrated Loudness I` / `LRA` / `TP` | `-18.0` / `7.0` / `-2.0` | Standard `loudnorm` loudness (LUFS), range (LU), and true-peak (dBTP) targets. |
| `Max Gain dB` | `15` | Safety gate in dB: streams needing more gain than this are copied unchanged instead of normalized (`0` disables the gate). |

**Flow Outputs:**
- **Output 1:** Output file with normalized/copied audio, optional generated stereo, and preserved video/subtitles/chapters/metadata.
- **Output 2:** No audio or no selected audio remains (the plugin never deletes files or Tdarr entries; connect a downstream handler if desired).

---

## Media Pipeline Helper (Optional 3-Node Integrity Pipeline)

[`src/mediaPipelineHelper/`](src/mediaPipelineHelper/) is an optional companion Tdarr FlowPlugin designed to wrap **GPU Normalize Audio** in a deterministic 3-node workflow:

1. **Node 1 — `Media Pipeline Helper` (`phase = prepare`):**
   - Validates original media admission (file-size bounds, stream/container readability, package ownership) and captures an immutable original-relative fingerprint.
   - Removes unwanted audio/subtitle languages, commentary tracks, optional SDH subtitles, and unwanted subtitle codecs (such as bitmap PGS/VobSub) while extracting preserved text subtitles cleanly.
   - Configures the shared host-wide **CPU & GPU concurrency limits** once on `prepare` — `finish` automatically inherits those limits via the signed handoff state.
   - Detects verified finished checkpoints and routes them straight to **Output 3** (`prepare` → `finish`) so retries never re-normalize or re-encode.
   - Libraries without a Tdarr output folder hold settled library media: those files go to **Output 4** untouched, for **GPU Normalize Audio** → **Replace Original File** in the same flow.
2. **Node 2 — `GPU Normalize Audio`:**
   - Runs GPU-accelerated normalization and releases its GPU slot before CPU-bound final muxing so another job can use the GPU immediately.
   - Connects **both Output 1 and Output 2** to Node 3 (`finish`).
3. **Node 3 — `Media Pipeline Helper` (`phase = finish`, flow node `Media finish`):**
   - Stream-copies already Direct-Play-ready **HEVC (`hvc1`)** and **AV1 (`av01`, including 10-bit HDR10 and Dolby Vision Profile 10 `dvwC`)** losslessly, or encodes legacy video codecs via NVENC to HEVC `hvc1` (using a GPU slot only when encoding is needed and preserving source VUI chroma location).
   - Writes `+faststart` MP4 (`moov` before `mdat`) for instant Plex Direct Play, embeds preserved and companion SRT subtitles (`1/1000` `mov_text`), preserves exact non-zero-start chapters and global tags, verifies full original-relative A/V/subtitle/timing/metadata integrity, and publishes atomically to the configured Completed Directory.
   - Optionally notifies **Radarr** or **Sonarr** via API (`Arr Host` + node-local `Arr API Key`, never written into logs or continuation files) and records durable import receipts.

**Automatic original cleanup (on when Media finish has an Arr connection).** A retained original is permanently deleted once its ordinary import is verified. Configure the matching Arr host and API key on **Media finish**; without them originals stay. The worker needs read access to the imported library at the paths returned by Radarr or Sonarr.

Each Finish job spends up to 15 minutes checking earlier publications before replacing its own file. No later jobs means no cleanup. The helper requires a registered download, the job's verified terminal publication record (Tdarr drops its own file record after import; one that still exists must show a successful transcode and health check), and two matching checks of the ordinary import, title and full archive and original hashes between two minutes and 24 hours apart. Jobs on other files may run in parallel; a job touching the publication's download, output or archive file, and incomplete or ambiguous cases keep the original. Subtitle and other sidecars move with the package and do not block cleanup; corrections and publications finished before the publication-owner record existed keep their original and take no check slot. Publication records stay in place.

To keep originals, place a `.retain` file in the **Decision and Publication State Directory** for the whole library, or in one `.retention` directory for a single original. Publications finished before this release are not enrolled automatically. To include them, run once per library as the Tdarr worker account from the installed helper's `runtime/bin` directory:

```sh
python3 -B media_retirement.py adopt /path/to/library-state radarr   # or sonarr
```

It enrolls only publications whose terminal processing evidence verifies and reports `enrolled`, `present` and `held` counts. `original-cleanup.json` from earlier versions is no longer read.

<details>
<summary>Real Tdarr Plugin UI Screenshots — <code>prepare</code> vs. <code>finish</code></summary>

#### `phase = prepare` (Admission, Cleanup & Global CPU/GPU Limits)
![Media Pipeline Helper Prepare Settings in Tdarr](pictures/tdarr-media-pipeline-helper-prepare-ui.png)

#### `phase = finish` (HEVC Video, Subtitles, Publication & Arr Handoff — CPU/GPU Limits Inherited)
![Media Pipeline Helper Finish Settings in Tdarr](pictures/tdarr-media-pipeline-helper-finish-ui.png)

</details>

| Setting | Phase | Default | Description |
| --- | --- | --- | --- |
| `Phase` | `prepare` / `finish` | `prepare` | Selects stage behavior (`prepare` before audio, `finish` after both audio outputs). |
| `Minimum File Size (MB)` / `Maximum File Size (MB)` | `prepare` | `0` / `50000` | Inclusive original input size bounds in decimal MB (`0` disables a bound). Out-of-bounds files route to Output 2 with audited rejection evidence. |
| `Keep Audio and Subtitle Languages` | `prepare` | `eng,und` | Comma-separated language codes retained during cleanup (audio normalization keeps its own explicit language selector in **GPU Normalize Audio**). |
| `Remove Commentary Tracks` | `prepare` | `true` | Removes identified commentary audio and subtitle streams. |
| `Remove SDH Subtitles` | `prepare` | `false` | Removes subtitles tagged as SDH (deaf and hard of hearing). |
| `Subtitle Codecs to Remove` | `prepare` | `hdmv_pgs_subtitle`, `dvd_subtitle`, `dvb_subtitle`, `eia_608`, `timed_id3`, `pgs`, `vobsub` | Comma-separated subtitle codecs stripped during prepare (leave empty to keep all codecs). |
| `Companion Subtitle Languages` | `finish` | `eng` | Comma-separated languages imported from companion `.srt` files. |
| `Companion Subtitle Default Language` | `finish` | `eng` | Default language tag assigned to untagged companion `.srt` files. |
| `Include Forced Companion Subtitles` | `finish` | `true` | Includes matching forced companion subtitles. |
| `Include Untagged Companion Subtitles` | `finish` | `true` | Includes untagged companion subtitles using the configured default language. |
| `HEVC Video Preset` / `HEVC Video Quality (QP)` | `finish` | `p5` / `25` | NVENC HEVC preset (`p1`–`p7`) and QP (`0`–`51`, lower = higher quality). Already-HEVC (`hvc1`) and AV1 (`av01`) video are copied unchanged. |
| `Max Concurrent CPU Tasks` | `prepare` (inherited) | `1` | Host-wide CPU concurrency limit across preparation, probes, copy muxing, verification, and publication (`0` disables). Hidden on `finish` because `finish` inherits `prepare`. |
| `Max Concurrent GPU Tasks` | `prepare` (inherited) | `1` | Host-wide GPU concurrency limit shared with **GPU Normalize Audio** (`finish` acquires a GPU slot only for NVENC video encoding; `0` disables). Hidden on `finish` because `finish` inherits `prepare`. |
| `Debug Logging` | `prepare` + `finish` | `false` | Enables full successful helper FFmpeg output in job logs. |
| `FFprobe Executable` | `prepare` + `finish` | *(empty)* | Optional explicit `ffprobe` path; empty resolves `FFPROBE` or `ffprobe` from `PATH`. |
| `Completed Directory` | `prepare` + `finish` | *(required)* | Shared completed output root configured identically on both helper nodes. |
| `Decision and Publication State Directory` | `prepare` + `finish` | *(required)* | Shared persistent directory storing immutable identity, hash, decision, ACK, and cleanup evidence outside published packages. |
| `Arr Application` / `Arr Host` / `Arr API Key` | `finish` | `radarr` / *(empty)* / *(empty)* | Optional Radarr/Sonarr API handoff (`Arr API Key` stays node-local and is never logged or written to handoff state). |
| `Import Receipt Directory` | `finish` | *(empty)* | Persistent directory for normal import receipts recorded after publication. |
| `Preserve Release Directory Name` | `finish` | `false` | Keeps the original release folder name inside `Completed Directory` while updating the media filename (recommended for standard downloaders using Arr Completed Download Handling). |
| `Require External Downloader Rejection Ack` | `prepare` + `finish` | `false` | Optional: waits for an external downloader receiver to acknowledge rejections before cleanup. Leave off for standard Tdarr/Arr setups. |
| `Verify Audio With CPU Oracle` | `prepare` + `finish` | `false` | Optional: runs a full 2-pass CPU `loudnorm` oracle audit against every normalized audio track before publication. Leave off in production for full GPU speed; enable for dev/regression audits. |

**Flow Outputs:**
- **Output 1:** `prepare`: verified prepared media for **GPU Normalize Audio**. `finish`: committed publication with separately recorded application-import outcome.
- **Output 2:** Confirmed rejection with durable decision evidence and owned package/Tdarr cleanup (plus optional external downloader acknowledgment when enabled).
- **Output 3 (`prepare` only):** Verified finished checkpoint — connect directly to helper `finish` to skip re-normalization and re-encoding.
- **Output 4 (`prepare` only):** The library has no Tdarr output folder, so the file is library media replaced in place — connect to a second **GPU Normalize Audio** and then **Replace Original File**.

---

## Architecture

Active source for both public plugins lives under [`src/`](src/); immutable normalizer release snapshots live under [`FlowPlugins/LocalFlowPlugins/audio/gpuNormalizeAudio/`](FlowPlugins/LocalFlowPlugins/audio/gpuNormalizeAudio/1.2.14/) (older `<= 1.2.8` releases remain available via Git tags and GitHub Releases).

- **GPU Normalize Audio (JS):** [`src/gpuNormalizeAudio/index.js`](src/gpuNormalizeAudio/index.js) & [`lib/`](src/gpuNormalizeAudio/lib/) — stream selection, language ordering, stereo fallback planning, CPU/GPU lock coordination, and direct clock final muxing.
- **Streaming Runtime & Native Helpers (Python / C):** [`src/gpuNormalizeAudio/runtime/bin/`](src/gpuNormalizeAudio/runtime/bin/) — streaming two-pass orchestration plus native C helpers (`audio_clock_mux`, `aac_encode_mt`, `opx_loudnorm_channel_stats`).
- **CUDA Kernels (CUDA C/C++):** [`src/gpuNormalizeAudio/runtime/cuda/`](src/gpuNormalizeAudio/runtime/cuda/) — GPU ports of FFmpeg `af_loudnorm.c` EBU R128 loudness, true-peak, dynamic gain/limiter feedback, and exact SWR resampling.
- **Media Pipeline Helper (JS / Python):** [`src/mediaPipelineHelper/lib/mediaPipelineEntry.js`](src/mediaPipelineHelper/lib/mediaPipelineEntry.js), [`lib/`](src/mediaPipelineHelper/lib/), & [`runtime/`](src/mediaPipelineHelper/runtime/) — `prepare`/`finish` orchestration, original-relative A/V/subtitle/clock/metadata evidence verification, NVENC/HEVC handling, atomic publication, and Radarr/Sonarr handoff.
- **Visuals & Real Tdarr Screenshots (`pictures/`):** Live Tdarr WebUI flow & plugin screenshots under [`pictures/`](pictures/) alongside [`pictures/performance.svg`](pictures/performance.svg) auto-generated from the `README.md` benchmark table via [`scripts/generate_pictures.js`](scripts/generate_pictures.js) (refreshed during release staging and verified by `./scripts/quality-check`).
- **Parity Diagnostics & Quality Gates:** [`diagnostics/`](diagnostics/) (sample-accurate `f32le` diff tools) and [`scripts/`](scripts/) (contract, manifest, picture-sync, and quality checks).

---

## Release History

Use **`1.2.14`** for the latest normalizer (standalone or wrapped with `Media prepare` / `Media finish`): one flow per media kind with in-place archive normalization (Output 4), default original cleanup after verified import, and media robustness fixes, at `1.2.13` speed with exact `100%` CPU parity ([release notes](release-notes/1.2.14.md)).

<details>
<summary>Older versions & timing history (1.2.13 → 0.0.x)</summary>

> Note: Releases from `1.1.11` onward benchmark the combined 5.1 + generated 2ch default workload (`Add Generated 2-Channel Track=true`); earlier rows measured primary-stream only.

| Version | 10 min GPU | 30 min GPU | Summary |
| --- | ---: | ---: | --- |
| **`1.2.13`** | `45.1s` | `127.2s` | Standard ISO `5.1`/`5.0` AAC layout fix (no PCE `unknown`), targeted fast version-refresh stream-copy repair, separate NVENC/CUDA locks, kernel-enforced `confirmFileDigest`, single-pass multi-audio/subtitle verification, transport clock reuse, stock downloader/Arr handoff, default-off production CPU oracle (`100%` parity, **`247.8s`** on `60min`, **`5.660x`** vs CPU). |
| `1.2.12` | `50.2s` | `165.6s` | Parallel GPU `6.1` (`7ch`) & `7.1` (`8ch`) CUDA kernels + `aac_encode_mt` layouts, GPU-lock-aware worker ETA, dynamic revision tag & skip, kernel `flock` concurrency, Linear-stereo parity fix, wired standalone ISO clock transport, stream-duration `Media finish` sanity check, CUDA EBU R128 slot deduplication (`100%` parity across 6 codecs + 7ch/8ch gate). |
| `1.2.11` | `53.2s` | `146.5s` | Plex Direct-Play `+faststart`/`hvc1` & lossless AV1 (`av01`) Dolby Vision Profile 10 `dvwC` + HDR10 preservation, NVENC `chroma_location`, `audio_clock_mux` CTTS/`mov_text` fixes, non-clamped chapters, multi-AU TrueHD & offset-audio verification (`100%` parity, `292.4s` on `60min`). |
| `1.2.10` | `53.2s` | `146.5s` | Standalone MKV `-copyts`/`-itsoffset` A/V sync, non-destructive `Remove Other Languages=false`, host-wide CPU concurrency + early GPU release, MP4 chapter `stts` & MKV→MP4 hardening, public `Media Pipeline Helper` (`100%` parity, `292.4s` on `60min`). |
| `1.2.9` | `51.5s` | `139.4s` | CUDA SWR resampling, parallel AAC-LC (`aac_encode_mt`), fused MT stats, direct clock mux (`24%`–`34%` faster than `1.2.8`, `100%` parity). |
| `1.2.8` | `71.1s` | `202.8s` | Promoted long-media defaults, fixed post-success stereo fallback teardown crash (`14%`–`17%` faster than `1.2.7`). |
| `1.2.7` | `86.1s` | `241.0s` | Parallel same-source 5.1 + generated 2ch routes on long jobs (`22%`–`30%` faster than `1.2.6`). |
| `1.2.6` | `104.8s` | `303.0s` | Original-only GPU first-pass acceleration (`13%`–`19%` faster than `1.2.5`). |
| `1.2.5` | `120.3s` | `359.2s` | Faster long 5.1 + 2ch combined jobs with exact parity. |
| `1.2.4` | `134.8s` | `400.8s` | Added fallback to undetected audio and safe no-audio failure guard. |
| `1.2.3` | `144.2s` | `405.3s` | Overlapped stats workers, release manifest checks, process cleanup hardening. |
| `1.2.2` | `177.5s` | `450.6s` | Added default-on `Remove Other Languages` with opt-out copy behavior. |
| `1.2.1` | `150.9s` | `438.5s` | Added `Normalize ONLY Languages`, no-match pass-through, cleaner default logs. |
| `1.2.0` | `155.7s` | `452.3s` | Fixed generated-stereo first-language scope. |
| `1.1.11`–`1.1.13` | `155.3s`–`217.2s` | `456.8s`–`634.9s` | Language-priority controls and iterative long-media stereo fallback speedups. |
| `1.1.0`–`1.1.10` | `114.9s` | `334.0s` | Streaming two-pass `gpuSourcePort`, GPU concurrency lock, and safe feedback-skip kernels. |
| `1.0` | — | — | First stable CPU-output matching line. |
| `0.0.x` | — | — | Pre-stable snapshots (some known not to match CPU output; rollback/debug only). |

</details>
