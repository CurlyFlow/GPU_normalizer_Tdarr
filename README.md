<div align="center">

![GPU Normalize Audio for Tdarr](pictures/hero-banner.svg)

<br/>

[![Latest Release](https://img.shields.io/badge/release-v1.2.27-10b981?style=for-the-badge&logo=github)](release-notes/1.2.27.md)
[![CPU Parity](https://img.shields.io/badge/CPU%20parity-100%25%20exact-059669?style=for-the-badge)](#performance)
[![Speed vs CPU](https://img.shields.io/badge/speed-5.1--5.7x%20vs%20CPU-06b6d4?style=for-the-badge&logo=nvidia&logoColor=white)](#performance)
[![CUDA Layouts](https://img.shields.io/badge/CUDA-2ch%20%E2%80%A2%205.1%20%E2%80%A2%206.1%20%E2%80%A2%207.1-76b900?style=for-the-badge)](#whats-inside)
[![Media Pipeline Helper](https://img.shields.io/badge/Media%20Helper-v0.1.13-8b5cf6?style=for-the-badge)](#media-pipeline-helper-optional-3-node-integrity-pipeline)

<p>
  <a href="#whats-inside"><b>Features</b></a> ·
  <a href="#performance"><b>Benchmarks</b></a> ·
  <a href="#flow-topologies"><b>Flow Topologies</b></a> ·
  <a href="#install--update"><b>1-Command Install</b></a> ·
  <a href="#gpu-normalize-audio--ui--settings"><b>Settings</b></a> ·
  <a href="#architecture"><b>Architecture</b></a> ·
  <a href="#release-history"><b>Changelog</b></a>
</p>

</div>

> [!WARNING]
> **USE AT YOUR OWN RISK · WIP** — *It might burn your house ;-)*

Move FFmpeg EBU R128 `loudnorm` audio normalization onto **NVIDIA CUDA GPUs** inside Tdarr while matching Tdarr's CPU-only `Normalize Audio` **sample-for-sample (`100%` decoded parity, `rms_diff = 0`)** — up to **`5.66×` faster** with zero giant PCM temp files. Run **GPU Normalize Audio** standalone in any Tdarr Flow, or pair it with the bundled **Media Pipeline Helper** (`prepare` → `GPU Normalize Audio` → `finish`) for a single 3-node integrity pipeline covering both download staging (HEVC NVENC + Radarr/Sonarr handoff) and atomic in-place archive libraries.

---

## What's Inside

![GPU Normalize Audio & Media Pipeline Helper Feature Overview](pictures/features-showcase.svg)

> [!TIP]
> **What's new in `v1.2.27` (`Media Pipeline Helper 0.1.13`):** Eliminates IEEE-754 AAC `stts` truncation via exact `asettb=1/sr,asetpts=N` + odd-512 non-AAC→AAC EOF verification, supports Blu-ray DTS XXCh single terminal EOF channel frames & fail-closed self-identity verification, handles sustained coarse-tick AC3 MKV stretch and 23-byte in-band HEVC MKV `+nofillin` copy evidence, prevents MP4 `tmcd` regeneration via `-write_tmcd 0`, safely reclaims stale empty completed folders, and isolates per-attempt verification stdout against tiered-cache eviction races. See [release-notes/1.2.27.md](release-notes/1.2.27.md).

---

## Performance

Tested on **i9-9900K @ 5 GHz (fresh CPU reference)** vs. **NVIDIA GTX 1050 Ti (GPU `1.2.13`)** using a 5.1 source with no existing stereo track (combined workload = normalized original 5.1 + generated normalized 2-channel fallback, both verified against Tdarr CPU `Normalize Audio`).

`Speed vs CPU` is measured `SRC_CPU / GPU` wall time (higher is faster). Short smoke clips are used for parity checks only and are excluded here.

![GPU Normalize Audio Performance vs Tdarr CPU Reference](pictures/performance.svg)

| Length | CPU Reference | GPU `1.2.13` | Speed vs CPU | vs `1.2.8` | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| **60 min** | `1402.7s` | **`247.8s`** | **`5.660x`** | `-38.0%` | 466% faster (`-43.2%` vs `1.2.12`) · 5.1 & +2ch parity passed |
| **30 min** | `715.2s` | **`127.2s`** | **`5.624x`** | `-37.3%` | 462% faster (`-23.2%` vs `1.2.12`) · 5.1 & +2ch parity passed |
| **10 min** | `230.5s` | **`45.1s`** | **`5.111x`** | `-36.6%` | 411% faster (`-10.2%` vs `1.2.12`) · 5.1 & +2ch parity passed |

<details>
<summary><b>Per-stream breakdown (Original 5.1 vs. Generated 2ch)</b></summary>

<br/>

| Length | Stream | CPU Reference | GPU `1.2.13` | Speed vs CPU | Result |
| --- | --- | ---: | ---: | ---: | --- |
| 60 min | Original 5.1 | `1103.4s` | `230.6s` | `4.785x` | 379% faster · 5.1 parity passed |
| 60 min | Generated 2ch | `299.2s` | `230.2s` | `1.300x` | 30% faster · +2ch parity passed |
| 30 min | Original 5.1 | `565.5s` | `117.8s` | `4.799x` | 380% faster · 5.1 parity passed |
| 30 min | Generated 2ch | `149.7s` | `116.8s` | `1.282x` | 28% faster · +2ch parity passed |
| 10 min | Original 5.1 | `181.2s` | `41.5s` | `4.372x` | 337% faster · 5.1 parity passed |
| 10 min | Generated 2ch | `49.3s` | `40.3s` | `1.224x` | 22% faster · +2ch parity passed |

</details>

---

## Flow Topologies

![Real Tdarr Flow Comparison: 27-Node Community Flow -> Unified 3-Node Pipeline](pictures/tdarr-flow-comparison.png)

<details>
<summary><b>Detailed Signal &amp; Routing Architecture (Download Staging vs. In-Place Archive + Standalone)</b></summary>

<br/>

![Unified 3-Node Pipeline and Standalone Flow Architecture](pictures/pipeline-architecture.svg)

</details>

### 1. Standalone Normalizer Flow

Drop **GPU Normalize Audio** directly into any Tdarr Flow and connect **Output 1** to **Replace Original File** (or any downstream step of your choice). `GPU Normalize Audio` never overwrites or deletes files on its own — and if a prior standalone `Replace Original File` run was interrupted, it safely restores non-wrapped `<source>.partial.old` backups before probing.

![Tdarr Standalone Flow: Input File -> GPU Normalize Audio -> Replace Original File](pictures/tdarr-flow-standalone.png)

### 2. Full 3-Node Integrity Pipeline (Optional, with Media Pipeline Helper)

Wrap **GPU Normalize Audio** with **Media Pipeline Helper** (`phase = prepare` before audio, `phase = finish` after **both** audio outputs). Connect `prepare` **Output 3** directly to `finish` to resume verified checkpoints without re-normalizing or re-encoding.

> [!IMPORTANT]
> Do **not** add *Replace Original File* after `finish`. One unified 3-node flow handles both library types automatically based on Tdarr's library output-folder setting:
> - **Download libraries (output folder enabled):** verified HEVC/AV1 `+faststart` MP4 publication into `Completed Directory` + optional Radarr/Sonarr handoff & post-import original retirement.
> - **Archive libraries (no output folder / in-place):** atomic POSIX `rename(2)` replacement in `Media finish`, plus configurable `In-Place Rejection Action` (`skip` / `delete` / `error`).

![Tdarr 3-Node Pipeline Flow: Prepare -> GPU Normalize Audio -> Finish](pictures/tdarr-flow-3node.png)

---

## Install & Update

### 1-Command Install / Update (Recommended)

Run on your Tdarr host against your `server/Tdarr/Plugins` directory — installs and updates safely into `LocalFlowPlugins` (never wiped by Tdarr's *Update Community Plugins*):

```bash
curl -fsSL https://raw.githubusercontent.com/CurlyFlow/GPU_normalizer_Tdarr/main/install.sh \
  | bash -s -- /path/to/tdarr/server/Tdarr/Plugins
```

> *(Tip: pass `--channel latest` before the path for a single `latest` folder so existing Flows pick up updates automatically without re-selecting the version.)*

Stop Tdarr before replacing a version used by active jobs. The installer requires Linux atomic-rename support, bounds downloads and archive expansion, validates available release manifests, and preserves executable permissions. Verification failures trigger rollback; uncertain recovery retains the old directory and reports its path. Unsupported filesystems refuse without deleting the installation.

<details>
<summary><b>Manual Install &amp; Optional Media Pipeline Helper Package</b></summary>

<br/>

1. Download `GPU_normalize_audio_tdarr-1.2.27.zip` from [GitHub Releases](https://github.com/CurlyFlow/GPU_normalizer_Tdarr/releases/tag/v1.2.27).
2. Extract it into your Tdarr plugins directory **keeping the version folder** (do not flatten):

   ```text
   FlowPlugins/LocalFlowPlugins/audio/gpuNormalizeAudio/1.2.27/index.js
   ```
3. In Tdarr WebUI click **Sync Plugins** (or restart Tdarr Server/Node) and select **GPU Normalize Audio** under **Local** Flow Plugins.
4. *(Optional 3-Node Pipeline)* The 1-command installer above also installs the **Media Pipeline Helper** its release was proven with. For a manual install, copy it from the release archive: `FlowPlugins/LocalFlowPlugins/video/mediaPipelineHelper/0.1.13/`. The [helper source](src/mediaPipelineHelper/) alone cannot run as a plugin — its built package includes generated `index.js`, shared JS modules, and runtime lock/mux binaries. Install matching packages on the server and every node.

</details>

> [!TIP]
> **Docker CUDA library path:** If CUDA loading fails with `libcuda.so.1: file too short` (or resolves the wrong driver library), set this on your Tdarr container:
> ```bash
> -e LD_LIBRARY_PATH=/usr/lib64:/usr/lib/x86_64-linux-gnu
> ```

---

## GPU Normalize Audio — UI & Settings

![GPU Normalize Audio Plugin Settings in Tdarr](pictures/tdarr-gpu-normalize-audio-ui.png)

<details open>
<summary><b>Plugin Inputs &amp; Flow Outputs</b></summary>

<br/>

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
- **Output 2:** No audio or no selected audio remains (the plugin never deletes files or Tdarr entries; connect `Media finish` or your own downstream handler).

</details>

---

## Media Pipeline Helper (Optional 3-Node Integrity Pipeline)

[`src/mediaPipelineHelper/`](src/mediaPipelineHelper/) wraps **GPU Normalize Audio** in a deterministic, fail-closed 3-node workflow:

| Stage | Responsibilities |
| --- | --- |
| **1. `Media Pipeline Helper` (`prepare`)** | Admits original media (size bounds, stream readability, package ownership), captures an immutable original-relative fingerprint, strips commentary/SDH/bitmap subtitles (PGS/VobSub), configures host-wide CPU & GPU `flock` limits once (inherited by `finish`), routes verified checkpoints straight to **Output 3**, and routes in-place archive libraries straight to audio + atomic finish. |
| **2. `GPU Normalize Audio`** | Runs CUDA `loudnorm` (`2ch`–`7.1`) + stereo fallback, releases its GPU slot before CPU muxing, and connects **both Output 1 and Output 2** to `finish`. |
| **3. `Media Pipeline Helper` (`finish`)** | **Downloads:** copies Direct-Play `hvc1` & `av01` (HDR10 + Dolby Vision `dvwC`) losslessly or encodes legacy video via NVENC HEVC, writes `+faststart` MP4 with embedded & sidecar SRTs, verifies full original-relative A/V/subtitle/clock/metadata proofs, publishes atomically, and notifies Radarr/Sonarr. **In-place Archives:** performs atomic POSIX `rename(2)` replacement or applies `In-Place Rejection Action` (`skip` / `delete` / `error`). |

<details>
<summary><b>Real Tdarr Plugin UI Screenshots — <code>prepare</code> vs. <code>finish</code></b></summary>

<br/>

#### `phase = prepare` (Admission, Cleanup & Global CPU/GPU Limits)
![Media Pipeline Helper Prepare Settings in Tdarr](pictures/tdarr-media-pipeline-helper-prepare-ui.png)

#### `phase = finish` (HEVC Video, Subtitles, In-Place Rejection Action, Publication & Arr Handoff)
![Media Pipeline Helper Finish Settings in Tdarr](pictures/tdarr-media-pipeline-helper-finish-ui.png)

</details>

<details>
<summary><b>Full Media Pipeline Helper Settings &amp; Outputs</b></summary>

<br/>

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
| `In-Place Rejection Action` | `finish` | `skip` | Action when an in-place library (no output folder) receives an audio rejection (e.g. `noSelectedAudio`): `skip` leaves the file untouched without failing the flow; `delete` verifies a canonical regular single-link file inside the library root, confirms it is still the file this job started with, unlinks it, and requests Tdarr removal (`removeFromTdarr: true`); `error` fails the flow without touching the file. |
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
- **Output 1:** `prepare`: verified prepared media (or in-place library input) for **GPU Normalize Audio**. `finish`: committed publication (with separately recorded Arr import outcome) or verified atomic in-place replacement.
- **Output 2:** Confirmed rejection with durable decision evidence and owned package/Tdarr cleanup (or in-place `skip` / `delete` outcome).
- **Output 3 (`prepare` only):** Verified finished checkpoint — connect directly to helper `finish` to skip re-normalization and re-encoding.

</details>

<details>
<summary><b>Automatic Post-Import Original Cleanup (Radarr / Sonarr)</b></summary>

<br/>

**Enabled automatically when `Media finish` has an Arr connection.** A retained original is permanently deleted only once its ordinary import is verified, a 5-minute settle grace period has elapsed, and a live pre-unlink re-verification passes (`media-original-retirement.v3`). Configure the matching `Arr Host` and `Arr API Key` on **Media finish**; without them originals stay untouched. The worker needs read access to the imported library paths returned by Radarr or Sonarr.

Each Finish job acquires a single-flight lock (`.cleanup-sweep.lock`) and checks up to `5` due earlier publications (for up to 60 seconds; full standalone sweeps check for up to 15 minutes) before replacing its own file, caching per-sweep Arr and local reads while keeping a live uncached check right before deletion. Repeated holds back off exponentially (`2 min` → `10 min` → `30 min` → `1 h`), missing-retention tickets stay skipped until a real retention directory exists, and Arr transport or `5xx` failures trip a circuit breaker immediately. The helper verifies the job's terminal publication record, the ordinary Arr import, title, archive identity (`3 MiB` sampled head/middle/tail digest; full SHA-256 for files `<= 3 MiB`), and retained-original metadata bound to its full admission hash before unlinking. Jobs on other files run in parallel; ambiguous or in-use packages keep their original.

To keep originals permanently, place a `.retain` file in the **Decision and Publication State Directory** for the whole library, or in one `.retention` directory for a single original. To enroll older publications finished before retirement existed, run once per library as the Tdarr worker account from the installed helper's `runtime/bin` directory:

```sh
python3 -B media_retirement.py adopt /path/to/library-state radarr   # or sonarr
```

It enrolls only publications whose terminal processing evidence verifies and reports `enrolled`, `present`, and `held` counts (`original-cleanup.json` from earlier versions is no longer read).

</details>

---

## Architecture

Active source for both public plugins lives under [`src/`](src/); immutable release snapshots live under [`FlowPlugins/LocalFlowPlugins/audio/gpuNormalizeAudio/`](FlowPlugins/LocalFlowPlugins/audio/gpuNormalizeAudio/1.2.27/) and [`FlowPlugins/LocalFlowPlugins/video/mediaPipelineHelper/`](FlowPlugins/LocalFlowPlugins/video/mediaPipelineHelper/0.1.13/) (older `<= 1.2.8` releases remain available via Git tags and GitHub Releases).

| Layer | Path | What It Owns |
| --- | --- | --- |
| **Normalizer Plugin (JS)** | [`src/gpuNormalizeAudio/`](src/gpuNormalizeAudio/) | Stream selection, language ordering, stereo fallback planning, host `flock` coordination, standalone `.partial.old` recovery, and direct clock final muxing. |
| **Streaming Runtime & Native C** | [`src/gpuNormalizeAudio/runtime/bin/`](src/gpuNormalizeAudio/runtime/bin/) | Two-pass `gpuSourcePort` streaming plus native C helpers (`audio_clock_mux`, `aac_encode_mt`, `opx_loudnorm_channel_stats`). |
| **CUDA Kernels (CUDA C/C++)** | [`src/gpuNormalizeAudio/runtime/cuda/`](src/gpuNormalizeAudio/runtime/cuda/) | GPU ports of FFmpeg `af_loudnorm.c` EBU R128 loudness, true-peak, dynamic gain/limiter feedback, and exact SWR resampling (`2ch`–`7.1`). |
| **Media Pipeline Helper (JS/Py)** | [`src/mediaPipelineHelper/`](src/mediaPipelineHelper/) | `prepare`/`finish` orchestration, original-relative A/V/subtitle/clock/metadata verification, NVENC/HEVC handling, atomic in-place replacement & rejection actions, and Radarr/Sonarr handoff. |
| **Visuals & Quality Gates** | [`pictures/`](pictures/), [`diagnostics/`](diagnostics/), [`scripts/`](scripts/) | Live Tdarr WebUI screenshots, custom feature/architecture SVGs, auto-synced [`performance.svg`](pictures/performance.svg), `f32le` parity diff tools, and contract/quality gates. |

---

## Release History

Use **`1.2.27`** for the latest normalizer (standalone or wrapped with bundled **`Media Pipeline Helper 0.1.13`**): exact `asettb=1/sr,asetpts=N` AAC framing without IEEE-754 `stts` truncation + odd-512 non-AAC→AAC EOF verification, Blu-ray DTS XXCh single terminal EOF channel frames & fail-closed self-identity short-circuit, sustained coarse-tick MKV stretch segmentation, 23-byte in-band HEVC `+nofillin` copy evidence, MP4 `-write_tmcd 0`, canonical empty-destination directory cleanup, and cache-eviction retry-path isolation — building on `1.2.26` 1-folder state consolidation, `1,000,000`-entry MP4 audio `stts`/`ctts` bounds, and negative-start TrueHD / MKV uniform shifting, `1.2.25` DRM `enca`/`encs` stream dropping and direct Arr rejection blocklisting, `1.2.24` single-hop MKV→MP4 promotion and `media-original-retirement.v3`, `1.2.23` fail-loudly Arr handoff and storm-safe sweeps, `1.2.22` clock/pause/cache tolerance, `1.2.21` in-place change protection, `1.2.20` complete legacy & Radarr v5+ retirement, `1.2.19` reboot-resilient `st_dev` handling, `1.2.18` finish-only **`In-Place Rejection Action`**, and `1.2.16` atomic in-place replacement (zero `Replace Original File` dependency), at `1.2.13` speed with exact `100%` CPU parity ([release notes](release-notes/1.2.27.md)).

<details>
<summary><b>Version &amp; Benchmark History (1.2.27 → 0.0.x)</b></summary>

<br/>

> Note: Releases from `1.1.11` onward benchmark the combined 5.1 + generated 2ch default workload (`Add Generated 2-Channel Track=true`); earlier rows measured primary-stream only.

| Version | 10 min GPU | 30 min GPU | Summary |
| --- | ---: | ---: | --- |
| **`1.2.27`** | not measured | not measured | Bundled `Media Pipeline Helper 0.1.13`: exact `asettb=1/sr,asetpts=N` AAC framing + odd-512 non-AAC→AAC EOF verification, Blu-ray DTS XXCh single EOF channel frame & fail-closed self-identity verification, sustained coarse-tick MKV stretch segmentation, in-band HEVC `+nofillin` copy evidence, MP4 `-write_tmcd 0`, canonical empty-destination cleanup, and cache-eviction retry-path isolation ([notes](release-notes/1.2.27.md)). |
| `1.2.26` | not measured | not measured | Bundled `Media Pipeline Helper 0.1.12`: 1-folder state consolidation with full retired sidecar pruning (`7d` TTL + `--drain-retired`), `.opx-cache-space` moved to `/tmp`, `1,000,000`-entry MP4 audio `stts`/`ctts` duration-table support (JS + native C), and uniform positive shifting + chapter shifting for negative-start TrueHD / MKV streams ([notes](release-notes/1.2.26.md)). |
| `1.2.25` | not measured | not measured | Bundled `Media Pipeline Helper 0.1.11`: DRM `enca`/`encs` track dropping (fail-closed on `encv`), direct Arr queue blocklist + auto-regrab for local & `notQualityUpgrade` rejections without `.history-registration`, bounded Arr-verified staging fake-folder guard, `120s` `manualimport` + scaled season-pack poll timeouts, `/api/v3/parse` retirement backfill, and normalizer/helper domain refactors ([notes](release-notes/1.2.25.md)). |
| `1.2.24` | not measured | not measured | Bundled `Media Pipeline Helper 0.1.10`: single-hop MKV→MP4 promotion, `-sub_charenc:s CP1252` fallback + failed-extraction rollback, MP4 inter-chapter gap bridging + `1 ms` Matroska chapter rounding, benign `mpeg2video` notice admission, `64 MiB` Arr catalog reads, streaming SHA-256 + `media-original-retirement.v3` with 30d pruning, and exact chapter/Arr failure diagnostics ([notes](release-notes/1.2.24.md)). |
| `1.2.23` | not measured | not measured | Bundled `Media Pipeline Helper 0.1.9`: fail-loudly Arr handoff verification, multi-episode Sonarr season-pack recovery, `3 MiB` sampled original retirement (`media-original-retirement.v2`), throttled storm-safe sweeps (single-flight lock, `25`-ticket cap, exponential backoff, Arr circuit breaker, `no-retention-dir` skip), fail-closed `sweep-idle`, and reduced Arr polling load ([notes](release-notes/1.2.23.md)). |
| `1.2.22` | not measured | not measured | Bundled `Media Pipeline Helper 0.1.8`: tolerates harmless HEVC frame-rate hints, early/late audio clocks, paused containers, and moving tiered-cache files; fixes default local rejection cleanup, pruned Arr command recovery, 100k state record listing, and bounded retirement hold reasons ([notes](release-notes/1.2.22.md)). |
| `1.2.21` | `45.1s` | `127.2s` | Bundled `Media Pipeline Helper 0.1.6`: in-place finish replaces or deletes only the file the job started with, prepare refuses an outdated Tdarr scan, and `.mkv` → `.mp4` never overwrites another file ([notes](release-notes/1.2.21.md)). |
| `1.2.20` | `45.1s` | `127.2s` | Bundled `Media Pipeline Helper 0.1.5` fixing legacy admission (`media-finish-sanity.v1` / pre-`processingAudit`) retirement, Radarr missing-`sceneName` (`originalFilePath`) & filename-stem `sourceTitle` matching, and fast preflight before archive hashing ([notes](release-notes/1.2.20.md)). |
| `1.2.19` | `45.1s` | `127.2s` | Bundled `Media Pipeline Helper 0.1.4` with reboot-resilient anonymous `st_dev` (`major == 0`) handling across the full retained-original verification & retirement chain ([notes](release-notes/1.2.19.md)). |
| `1.2.18` | `45.1s` | `127.2s` | Bundled `Media Pipeline Helper 0.1.3` with finish-only `In-Place Rejection Action` (`skip`/`delete`/`error`), single-link + library-root delete guardrails, and isolated prepare/finish policy validation ([notes](release-notes/1.2.18.md)). |
| `1.2.17` | `45.1s` | `127.2s` | Bundled `Media Pipeline Helper 0.1.2` with reboot-resilient anonymous `st_dev` publication verification and parallelized quality/contract gates ([notes](release-notes/1.2.17.md)). |
| `1.2.16` | `45.1s` | `127.2s` | Bundled `Media Pipeline Helper 0.1.1` with atomic POSIX `rename(2)` in-place finish (removed `Replace Original File` & Output 4), standalone `.partial.old` recovery, and direct `ffprobe` fallback ([notes](release-notes/1.2.16.md)). |
| `1.2.13` | `45.1s` | `127.2s` | Standard ISO `5.1`/`5.0` AAC layout fix (no PCE `unknown`), targeted fast version-refresh stream-copy repair, separate NVENC/CUDA locks, kernel-enforced `confirmFileDigest`, single-pass multi-audio/subtitle verification, transport clock reuse, stock downloader/Arr handoff, default-off production CPU oracle (`100%` parity, **`247.8s`** on `60min`, **`5.660x`** vs CPU). |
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
