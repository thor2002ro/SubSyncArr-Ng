# 🧬 SubSyncArr-Ng

**SubSyncArr-Ng** (Next-Generation) is an automated subtitle synchronization suite designed to run in Docker. It scans movie and TV show libraries on demand or on a cron schedule and synchronizes subtitles using **ffsubsync**, **autosubsync**, **alass**, and the speech recognition engine **SubSync**. All four engines are enabled by default.

By default, SubSyncArr-Ng preserves original subtitles and creates a separate synchronized copy for each engine, for use in Plex, Jellyfin, Emby, and Kodi. Original replacement is opt-in and requires exactly one selected engine.

---

## 🌟 What's New in SubSyncArr-Ng

- **Detailed Dashboard**: Compact run metrics, active-file and engine status, bounded live output, watched folders, scheduling, engine totals, searchable file results, and run history. Light/dark themes follow your system preference and remember your selection.
- **Four Engines Enabled by Default**: `ffsubsync`, `autosubsync`, `alass`, and `subsync` share the same default selection across discovery, processing, task accounting, and the dashboard. Existing deployments with an explicit three-engine `INCLUDE_ENGINES` value must add `subsync` to that value to use all four.
- **Engines Built from Pinned Git Sources**: Dedicated Docker stages build all four engines. Source revisions are recorded in image labels and `/app/engine-sources.json`; build arguments select replacement revisions.
- **Safe Engine Execution**: Media paths are passed as literal arguments, legacy subtitle encodings use temporary UTF-8 input, and a regular, nonempty output is required for success. Failed or partial outputs are cleaned up. ffsubsync's structured API result is checked through a Python bridge.
- ⚡ **Live File Logs**: The Active run panel combines recent engine output across files. Pause view stops scrolling updates while collection continues; resume shows the buffered output.
- 📄 **Detailed File Log Modal**: Inspect a file's buffered log, reported engine durations, and captured stdout/stderr. Dialogs are bound to their run so output from a later run cannot be mixed into an earlier one.
- 🗑️ **Orphaned Subtitle Cleanup (`DELETE_ORPHANED_SRT=true`)**: Moves unmatched subtitles and synced copies into a recoverable hidden folder beside the source.
- 🎯 **Smart TV Episode Number Matching**: Intelligently resolves episode numbering differences between subtitles and videos (e.g., matching `00x20` to `S00E20`), preventing valid TV subtitles from being misidentified as orphans.
- 🛠️ **MKV Attachment Streams Fix for `alass`**: Includes an integrated `ffprobe` wrapper that handles MKV files containing embedded attachment streams (such as subtitle fonts or cover art) without crashing Rust's JSON deserializer.
- ⚡ **Continuous Worker Pool**: Dynamic queue-based concurrency replaces rigid batching—as soon as any worker completes a file, it immediately pulls the next file from the queue, maximizing CPU utilization.
- 🧬 **Dual-Fingerprint Anti-Loop (Video + SRT)**: Prevents endless re-processing loops when external tools (Bazarr, Plex, promotion scripts) rename or move synced subtitles. Computes a fast header/tail SHA-256 for the video and full SHA-256 for the subtitle. If Bazarr downloads an updated/better subtitle, SubSyncArr-Ng automatically detects the change and resyncs!
- ↻ **Interactive Circuit Breaker Reset**: Reset a skipped engine from its file-result chip or file-log dialog after three consecutive failures.
- 📁 **Extended Video Formats**: Native support for `.mkv`, `.mp4`, `.avi`, `.mov`, `.ts`, `.m4v`, `.webm`, `.wmv`, and `.flv`.

---

## ⚙️ Synchronization Engines

No single subtitle synchronization algorithm works perfectly for every scenario (movies, TV shows, PAL/NTSC frame rate changes, commercial breaks, noisy audio, or sparse forced dialogue). SubSyncArr-Ng enables **four complementary engines by default**:

```
                        Input subtitle (.srt)
                                 │
          ┌───────────────┬───────┴───────┬───────────────┐
          ▼               ▼               ▼               ▼
      ffsubsync       autosubsync        alass          subsync
          │               │               │               │
          ▼               ▼               ▼               ▼
   .ffsubsync.srt  .autosubsync.srt    .alass.srt     .subsync.srt
```

### 1. `ffsubsync` (Fast Forward Subtitle Sync)

- **Technology**: Python + WebRTC Voice Activity Detection (VAD) + Fast Fourier Transform (FFT).
- **How it works**: Uses ffmpeg to extract the audio stream and translates both the audio voice activity and the subtitle timestamps into mathematical signals. It applies FFT-accelerated cross-correlation to find the optimal global linear offset and speed skew.
- **Best for**: Standard movie releases, linear delays (e.g. subtitles starting 5 seconds too late), and frame-rate conversions (e.g. 23.976 fps to 25.000 fps).
- **Speed**: Extremely fast (typically 5–15 seconds).
- **Output**: `<filename>.<lang>.ffsubsync.srt`
- **Success check**: The app checks ffsubsync's Python API result as well as the output file. An upstream CLI exit code of zero alone can also mean synchronization failed. For non-Docker installs, set `FFSUBSYNC_PYTHON` to the Python interpreter in your ffsubsync environment.

### 2. `autosubsync` (Acoustic Feature & Speech Detection)

- **Technology**: Python + NumPy/SciPy + Pretrained Neural Acoustic Model.
- **How it works**: Computes Mel-Frequency Cepstral Coefficients (MFCC) and energy spectrograms from the audio track. A trained machine learning model identifies speech frames and computes correlation curves against dialogue blocks across a spectrum of candidate skew factors.
- **Best for**: Clean movie dialogue and studio audio tracks where speech cadence can be reliably matched.
- **Special Handling in Ng**: Autosubsync skips forced subtitles by default because their dialogue is sparse; the other selected engines still run. Internal parallelism defaults to 1 to reduce memory use. `AUTOSUBSYNC_MAX_SHIFT_SECS` optionally sets its maximum timestamp shift.
- **Output**: `<filename>.<lang>.autosubsync.srt`

### 3. `alass` (Automatic Language-Agnostic Subtitle Synchronization)

- **Technology**: Rust + Dynamic Programming Alignment.
- **How it works**: Analyzes pauses and voice segments using advanced dynamic programming. Unlike pure linear-shift tools, `alass` can split subtitles into independent segments and align each chunk separately.
- **Best for**: TV shows with commercial breaks, Director's Cut vs Theatrical releases, or video files where scenes have been added or removed in the middle of the timeline.
- **Speed**: Blazing fast native Rust execution (typically 3–10 seconds).
- **Output**: `<filename>.<lang>.alass.srt`
- **Extra options**: `ALASS_EXTRA_ARGS` accepts quoted/escaped CLI arguments, such as `--no-split --split-penalty 15`. They are parsed into an argument array without shell expansion or command execution.

### 4. `subsync` (Subtitle Speech Synchronizer)

- **Source**: [nekiklokan/subsync](https://github.com/nekiklokan/subsync), the modernized SubSync fork, pinned in the Docker build.
- **How it works**: Recognizes words in the video's audio and correlates them with subtitle words to correct delay and pace. Different subtitle/audio languages require an available dictionary from upstream.
- **Output**: `<filename>.<lang>.subsync.srt`, always UTF-8. Legacy-encoded input is normalized temporarily; the original source is preserved unless replacement is explicitly enabled.
- **Engine selection**: All four engines are enabled by default (`INCLUDE_ENGINES=ffsubsync,autosubsync,alass,subsync`). Set `INCLUDE_ENGINES=subsync` to use it alone, or specify a subset to choose engines explicitly.
- **Languages**: Subtitle language comes from the filename (`movie.en.srt`, `movie.ron.forced.srt`) or `SUBSYNC_SUB_LANG`. Reference language comes from the selected audio stream's metadata or `SUBSYNC_REF_LANG`. Set the latter when audio metadata is missing or wrong. These settings accept upstream's two- or three-letter language codes, for example `en` / `eng`.
- **Language compatibility**: Common ISO aliases are normalized to upstream's model keys (`ron` → `rum`, `deu` → `ger`, `fra` → `fre`). Explicit unsupported language overrides fail clearly. The fork's language table and available assets limit support; selecting a speech backend does not add missing language entries.
- **Audio selection**: SubSync prefers dialogue matching the requested language. When it needs to infer the language, it prefers tracks with supported language tags over untagged tracks, favoring the default among supported tracks. `SUBSYNC_REF_STREAM` selects an explicit **1-based absolute container stream number**, counting video and other streams too. Without `SUBSYNC_REF_LANG`, ffprobe reads that stream's language and normalizes it to the upstream model key. Missing or unsupported metadata fails with instructions to set `SUBSYNC_REF_LANG`. With **Match audio to subtitle language** enabled and no explicit stream, the configured reference language is a preference. If SubSync falls back to dialogue in another supported language, it uses that track's language for recognition and logs the mismatch. To override incorrect metadata, set both the stream and language or disable automatic matching.
- **PocketSphinx models and dictionaries**: Downloaded automatically on first use. The Docker build copies the local configuration template from `assets/subsync/config.py.template`, based on the pinned SubSync source with its asset URL changed to the original project's catalog because the fork's URL returns 404. Its license is included in `assets/subsync/LICENSE.txt`. Internet access is needed for uncached assets; missing languages/models/dictionaries fail with engine logs. Docker persists this cache at `/app/data/subsync`, covered by the existing `/app/data` volume. Allow time for downloads within `SYNC_ENGINE_TIMEOUT_MS`.
- **Concurrency and timeout**: `MAX_CONCURRENT_SYNC_TASKS` controls concurrent subtitle files for SubSync too; `SUBSYNC_JOBS=1` separately limits each process's internal decoder workers. The app waits for each starting process to confirm its assets are ready before launching another SubSync process. If a model or dictionary is missing, further launches wait for its download to finish; alignment then runs concurrently under a shared cache read lock. Whisper model installation uses a separate lock so it can proceed during active alignments. Other missing assets require exclusive access to the shared cache. The engine timeout includes startup queueing, metadata probing and lock waiting. A timeout releases the lock automatically.
- **Speech backend**: The Docker image bundles PocketSphinx (`sphinx`), Vosk, and Whisper. PocketSphinx remains the default. Vosk and Whisper use local models. [Speech model and GPU setup](#vosk-and-whisper-models).

Example for Romanian subtitles with English audio:

```yaml
environment:
  - INCLUDE_ENGINES=subsync
  - SUBSYNC_SUB_LANG=ron
  - SUBSYNC_REF_LANG=eng
```

For a non-Docker installation, build the pinned fork with FFmpeg development
headers, PocketSphinx 5.1.1, Python development headers, pkg-config and a C++ compiler.
Install FFmpeg and ffprobe for runtime use. Apply the patches in `assets/subsync/`
as shown in the Dockerfile. The PocketSphinx 5 patch replaces the old SphinxBase
API with the built-in endpointer. Legacy silence and VAD tuning keys are ignored.
Install SubSync in a Python venv and set `SUBSYNC_PYTHON` to that venv's Python
interpreter. Check `subsync --cli --help` before enabling it.

---

## 🔄 What Happens During a Scan? (The Workflow)

1. **Discovery & Filtering**: SubSyncArr-Ng scans all paths configured in `SCAN_PATHS` for `.srt` files. Files that are already synchronized (or whose synced outputs already exist) are skipped to save system resources.
2. **Video Association**: The engine pairs each `.srt` file with its video file in the same directory:
   - First by exact name match.
   - Then by progressive tag stripping (removing release group, audio, and resolution tags).
   - Finally by TV episode pattern matching (`00x20` matches `S00E20`, including names such as `Show_00x20_HD.mkv`). When both files name the series, the names must agree after normalizing punctuation, spacing and case. A conflicting series name stops processing and preserves the subtitle.
3. **Orphan Cleanup**: Matching ignores case and prefers the longest matching video name. Multiple matches at the same priority (including episode-number fallback) report an error and preserve the subtitles. If a subtitle has no corresponding video file in its directory and `DELETE_ORPHANED_SRT` is enabled, the source and synced copies move to quarantine.
4. **Multi-Engine Execution**: Each enabled engine runs in sequence:
   - Real-time stdout and stderr output is streamed live to the Web UI via WebSockets.
   - Each engine produces its own separate `.srt` output.
   - If an engine fails or reports insufficient fit, the remaining engines still run. A file can therefore have both passed and failed engine results.
5. **Database & History**: Results and timestamps are recorded in SQLite. Full run logs are stored in a `logs/` directory beside the database; per-engine stdout/stderr is retained with file results.

---

## 🚀 Quick Start

### Git source builds

All four engines are built inside dedicated Docker builder stages. The runtime
image contains installed Python environments and the compiled Rust executable;
the repository's old `bin/alass` executable is excluded from the build context.

All engine stages and the application builder reuse one `build-base` stage, so
Python, compilers, and media development libraries are installed once. Only the
alass stage adds the Rust toolchain. Each engine declares its own revision build
argument, keeping the other engine stages cached when one revision changes.
Application builds copy only their source and configuration; README and Dockerfile
changes do not trigger TypeScript compilation. Keep Docker's build cache to reuse
these stages on subsequent builds; `--no-cache` forces them to run again.

The defaults pin the latest upstream default-branch commits checked on
**2026-10-27**:

| Engine      | Upstream                                                        | Commit                                     | Docker target         |
| :---------- | :-------------------------------------------------------------- | :----------------------------------------- | :-------------------- |
| ffsubsync   | [smacke/ffsubsync](https://github.com/smacke/ffsubsync)         | `de310ac6944b8260431a48ee741e7063cec49b0f` | `ffsubsync-builder`   |
| autosubsync | [oseiskar/autosubsync](https://github.com/oseiskar/autosubsync) | `50a5b547e710ae53aba39d4b8bf2ce3e07002ab3` | `autosubsync-builder` |
| alass       | [kaegi/alass](https://github.com/kaegi/alass)                   | `874f02d9577182752a0f969b6d6b98fd65bdf1fc` | `alass-builder`       |
| SubSync     | [nekiklokan/subsync](https://github.com/nekiklokan/subsync)             | `1ff7bc91b87fe6644250323b8add790f8a9df2f2` | `subsync-builder`     |

To build an individual engine container for inspection, use its target:

```bash
docker build --target alass-builder -t subsyncarr-alass-builder .
```

Full image builds use all four stages automatically. Installed revisions are
recorded in `/app/engine-sources.json` and image labels named
`io.subsyncarr.<engine>.revision`. Builds use the pinned snapshot; they do not
silently change to newer commits when a Docker cache is reused. Refresh the
`FFSUBSYNC_COMMIT`, `AUTOSUBSYNC_COMMIT`, `ALASS_COMMIT`, or `SUBSYNC_COMMIT`
build argument with a full upstream commit SHA to update an engine.

Autosubsync omits its pretrained model from Git. Its code is built from the Git
checkout with the upstream release's checksum-verified JSON model bundled as
data; model provenance and license are in `assets/autosubsync/`. Python/Rust
dependencies come from their package registries. All Docker stages use Alpine 3.24 with musl.
Node.js 26 and FFmpeg 8.1 come from Alpine. FFmpeg, ffprobe and SubSync use the
same shared libraries. The image builds [PocketSphinx 5.1.1](https://github.com/cmusphinx/pocketsphinx/releases/tag/v5.1.1),
Vosk 0.3.50 and whisper.cpp 1.9.6 from checksum-pinned sources. The first build
compiles Kaldi and Vulkan shaders and can take several minutes. Set
`--build-arg VOSK_BUILD_JOBS=2` to reduce compiler memory use on smaller hosts.

### Build and verify the local image

Run `./builder.sh` from the checkout. Docker builds the current source, then the
script starts a disposable container without external network access or media mounts.
It verifies the dashboard files, engine selector, force option and retry settings
before tagging the image `subsyncarr-ng:latest`.

To limit compiler memory use, run `./builder.sh --build-arg VOSK_BUILD_JOBS=2`.
The script does not publish images or replace running containers. With the
included Compose file, apply the verified image using
`docker compose up -d --no-build --pull never subsyncarr`.

### Using Docker Compose

Create or update your `docker-compose.yaml`:

```yaml
name: subsyncarr

services:
  subsyncarr:
    build:
      context: .
      dockerfile: Dockerfile
    image: subsyncarr-ng:latest
    container_name: subsyncarr
    ports:
      - '127.0.0.1:3030:3000' # Web UI at http://localhost:3030
    volumes:
      # Mount your media directories
      - /path/to/movies:/movies
      - /path/to/tv:/tv
      - /path/to/appdata/subsyncarr:/app/data # SQLite database & logs
    restart: unless-stopped
    deploy:
      resources:
        limits:
          memory: 2048M # Recommended for 4K / high-bitrate media
        reservations:
          memory: 256M
    environment:
      - PUID=1000
      - PGID=100
      - TZ=Europe/Rome
      - CRON_SCHEDULE=0 0 * * * # Automatic scan daily at midnight
      - SCAN_PATHS=/movies,/tv
      - EXCLUDE_PATHS=/movies/temp,/tv/downloads
      - MAX_CONCURRENT_SYNC_TASKS=1
      - INCLUDE_ENGINES=ffsubsync,autosubsync,alass,subsync
      - REPLACE_ORIGINAL_SUBTITLE=false
      - AUTOSUBSYNC_PARALLELISM=1
      - AUTOSUBSYNC_SKIP_FORCED=true
      - DELETE_ORPHANED_SRT=false
      # Optional engine overrides; omit to use automatic/default behavior:
      # - AUTOSUBSYNC_MAX_SHIFT_SECS=120
      # - ALASS_EXTRA_ARGS=--no-split --split-penalty 15
      # - SUBSYNC_SUB_LANG=ron
      # - SUBSYNC_REF_LANG=eng
      # - SUBSYNC_REF_STREAM=2
      # - SUBSYNC_JOBS=1
      # - SYNC_ENGINE_TIMEOUT_MS=1800000
```

Run the container:

```bash
docker compose up -d
```

After pulling application or engine-build changes, rebuild the image:

```bash
docker compose up -d --build
```

After editing only `environment`, run `docker compose up -d` to recreate the
changed service; `docker compose restart` does not apply new environment values.
SubSync may download language models or dictionaries on first use. Keep
`/app/data` mounted, allow time for downloads, and set `SUBSYNC_REF_LANG` when
the selected audio stream lacks supported language metadata.

Open your browser at **`http://localhost:3030`**. For remote access, use an authenticated reverse proxy on the Docker host. Require authentication for both the HTTP routes and the WebSocket upgrade at `/ws`, and keep port 3030 bound to loopback. You can also set `DASHBOARD_AUTH` to `username:password` to require Basic authentication in the app for both HTTP and WebSocket requests. Use HTTPS for remote Basic authentication.

---

## 📋 Configuration Options

Set runtime variables under the service's `environment` in Docker Compose or
pass them with `docker run -e NAME=value`. Paths refer to locations **inside the
container**. Defaults below describe the application/image; the Compose example
sets its own user/group IDs and timezone.

### Scanning and engine selection

| Variable                    | Default                               | Description                                                                                                                                                 |
| :-------------------------- | :------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SCAN_PATHS`                | `/scan_dir`                           | Comma-separated absolute scan roots, such as `/movies,/tv`; mount the corresponding host directories.                                                       |
| `EXCLUDE_PATHS`             | _(none)_                              | Comma-separated directory prefixes to exclude from scans.                                                                                                   |
| `SYNC_LANGUAGES`            | _(none)_                              | Comma-separated language tags, e.g. `en,ron`. Matches the final dot-separated filename tag immediately before `.srt`; unset scans all languages.            |
| `CRON_SCHEDULE`             | `0 0 * * *`                           | Five-field cron schedule in the container's timezone. Use `disabled` for manual scans only.                                                                 |
| `MAX_CONCURRENT_SYNC_TASKS` | `1`                                   | Number of subtitle files processed concurrently. Engines execute sequentially within each file.                                                             |
| `INCLUDE_ENGINES`           | `ffsubsync,autosubsync,alass,subsync` | Selected engines, in execution order. Names are trimmed; an unset or empty list uses all four. Set a subset explicitly when needed.                         |
| `REPLACE_ORIGINAL_SUBTITLE` | `false`                               | Set `true` to move a successful engine output over the original subtitle. Requires exactly one selected engine. Disabled for automatically repaired inputs. |
| `DELETE_ORPHANED_SRT`       | `false`                               | Quarantines unmatched subtitles and their engine-suffixed copies. Set `true` to enable it.                                                    |

When upgrading from a three-engine deployment, update an explicit
`INCLUDE_ENGINES=ffsubsync,autosubsync,alass` value to include `subsync`. A source
with only the earlier three outputs remains eligible until the selected fourth
engine's output is available.

### Output filenames

| Variable             | Default       | Example output             |
| :------------------- | :------------ | :------------------------- |
| `FFSUBSYNC_SUFFIX`   | `ffsubsync`   | `movie.en.ffsubsync.srt`   |
| `AUTOSUBSYNC_SUFFIX` | `autosubsync` | `movie.en.autosubsync.srt` |
| `ALASS_SUFFIX`       | `alass`       | `movie.en.alass.srt`       |
| `SUBSYNC_SUFFIX`     | `subsync`     | `movie.en.subsync.srt`     |

Standard engine output suffixes are excluded from discovery even when that
engine is disabled. Custom suffixes are recognized only for enabled engines, so
an inactive custom suffix cannot hide original language-tagged subtitles. Before
disabling an engine with a custom suffix, move or exclude its generated files if
they should remain outside later scans. Selected engine suffixes and the
translation suffix must be distinct, ignoring case. Conflicting settings are
rejected before launch and when editing a run.

All engines require a regular, nonempty output before reporting success or
skipping an existing result. Empty outputs are retried even when input
fingerprints match a previous run. Failed/partial outputs are removed, and media
paths are passed as literal process arguments. If the original changes while
an engine is working, replacement fails and both files are kept. Successful
replacement consumes the generated copy. The fingerprint cache prevents endless reprocessing
when that copy has been consumed by replacement or an external tool.

### ffsubsync, autosubsync, and alass

| Variable                     | Default                     | Description                                                                                                                                                                                                                     |
| :--------------------------- | :-------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FFSUBSYNC_PYTHON`           | `/opt/ffsubsync/bin/python` | Interpreter containing ffsubsync. Runs the bundled API bridge, which checks the structured synchronization result as well as process exit and output. Set this to your ffsubsync environment's Python for a non-Docker install. |
| `AUTOSUBSYNC_PARALLELISM`    | `1`                         | Internal autosubsync worker count, separate from file-level concurrency.                                                                                                                                                        |
| `AUTOSUBSYNC_MAX_SHIFT_SECS` | _(upstream default)_        | Optional maximum timestamp shift in **seconds**, passed as `--max_shift_secs`. Omit to use the bundled upstream version's default.                                                                                              |
| `AUTOSUBSYNC_SKIP_FORCED`    | `true`                      | Skip autosubsync for forced subtitles; other selected engines still run. Set `false` to attempt autosubsync too.                                                                                                                |
| `ALASS_EXTRA_ARGS`           | _(none)_                    | Extra CLI options, e.g. `--no-split --split-penalty 15` or `--encoding-inc "utf-8"`. Quotes and escapes form arguments; shell variables, substitutions, and operators are passed literally.                                     |

### SubSync speech alignment

| Variable                | Default                              | Description                                                                                                                                                                                                           |
| :---------------------- | :----------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUBSYNC_VOSK_MODEL` | `auto` | Choose by reference audio language or use a [Vosk catalog key](src/voskModels.json). |
| `SUBSYNC_SPEECH_ENGINE` | `sphinx`                             | `sphinx`, `vosk`, or `whisper`. All three are bundled. Vosk and Whisper need local models.                                                          |
| `SUBSYNC_WHISPER_MODEL` | `large-v3-turbo-q5_0` | Default Whisper model for scheduled runs and the WebUI on CPU and Vulkan. |
| `SUBSYNC_WHISPER_GPU` | `1` | Whisper automatically uses available Vulkan hardware. Set to `0` to force CPU. |
| `SUBSYNC_SUB_LANG`      | _(automatic)_                        | Subtitle language override. Otherwise inferred from the original filename, with upstream detection used when no tag is available. Accepts supported two-/three-letter aliases, e.g. `en`, `eng`, `ron`.               |
| `SUBSYNC_REF_LANG`      | _(audio metadata)_                   | Reference language override. With automatic matching enabled, set `SUBSYNC_REF_STREAM` too to force a language despite conflicting metadata.                                          |
| `SUBSYNC_REF_STREAM`    | _(automatic selection)_               | Positive **1-based absolute container stream number**, including video and other streams. For example, a video stream followed by an audio stream makes that audio stream number `2`.                                 |
| `SUBSYNC_PYTHON`        | `/opt/subsync/bin/python`            | Interpreter containing the pinned SubSync fork. Runs the bundled bridge, which coordinates concurrent cache readers and missing-asset downloads. Set this to your SubSync venv's Python for a non-Docker install.     |
| `SUBSYNC_JOBS`          | `1`                                  | Positive integer limiting internal decoder workers per process. File concurrency follows `MAX_CONCURRENT_SYNC_TASKS`.                                                                                                 |
| `SUBSYNC_FFPROBE_PATH`  | `/usr/bin/ffprobe`                   | Direct metadata-probe executable. Its invocation bypasses the image's PATH wrapper so timeout handling reaches the probe process.                                                                                     |
| `SUBSYNC_LOCK_PATH`     | `~/.config/subsync/.subsyncarr.lock` | Shared read lock during alignment. Whisper and Vosk use adjacent `.whisper` and `.vosk` locks. When SubSync is enabled, startup checks that the application user can open the shared lock and the selected backend’s lock for writing. All instances sharing the cache must use the same lock file. The image links `~/.config/subsync` to persistent `/app/data/subsync`. |

PocketSphinx models and translation dictionaries are downloaded on first use and
reused from `/app/data/subsync`. Runs with every required asset cached skip update checks;
fetching a missing asset can also update other assets required by that job. Keep that directory on persistent storage using
the `/app/data` volume. SubSync normalizes common aliases such as `ron` → `rum`
and `deu` → `ger`; available languages and dictionaries depend on its upstream
assets.

To override languages while retaining all four default engines:

```yaml
environment:
  - INCLUDE_ENGINES=ffsubsync,autosubsync,alass,subsync
  - SUBSYNC_SUB_LANG=ron
  - SUBSYNC_REF_LANG=eng
  - SUBSYNC_JOBS=1
```

### Vosk and Whisper models

If SubSync is enabled and `SUBSYNC_SPEECH_ENGINE` selects Whisper or Vosk, the
container downloads the needed default model at startup and caches it on the
data volume. Whisper defaults to multilingual **Large V3 Turbo Q5_0** on both CPU and GPU. Vosk 0.3.50 prepares **English LGraph** (125 MiB) when automatic selection is enabled and `SUBSYNC_REF_LANG` is English or unset.
When a dashboard run selects a different backend, SubSync prepares its model on
first use. If a download fails at startup,
the WebUI still starts and a run can retry the download.

In **Run settings**, select **SubSync**, choose **Whisper** as the speech engine and pick a **Whisper model**.
Retry attempts inherit the run settings unless overridden. For example, try `small` first and
`large-v3-turbo-q5_0` next. Use force to reprocess an existing result with a different model.
The selector shows the approximate download size. Available multilingual models include Tiny,
Base, Small, Medium, Large V3 and Large V3 Turbo with the quantizations in [the catalog](src/whisperModels.json).

For scheduled Whisper runs, set `SUBSYNC_SPEECH_ENGINE=whisper` and optionally
`SUBSYNC_WHISPER_MODEL=small` (or any catalog key). GPU acceleration is independently
controlled by `SUBSYNC_WHISPER_GPU`. The bridge verifies downloads against pinned SHA-256
hashes before publishing them in `/app/data/subsync/assets/speech/whisper/`.
Each Whisper sync checks the cached model against its SHA-256 hash before loading it.
This adds a local read per attempt. Old verification markers are ignored. If a download
is interrupted, the next Whisper preparation removes abandoned temporary downloads.
Attempt history shows the effective speech engine and, for Whisper, the selected model.
Allow about 548 MiB for the default and extra disk space for each additional model.
CPU processing with Turbo can be slower than with Tiny.

Model selection follows attempt, run, then environment overrides. With no override,
custom language descriptors still take precedence over the built-in default. The exact
legacy Tiny descriptor `{"whisper":{"model":"./ggml-tiny-q5_1.bin"}}` is ignored and left
intact. Set `SUBSYNC_WHISPER_MODEL=tiny-q5_1` to keep using that model.

In **Run settings**, select **SubSync** and **Vosk**. The **Vosk model** selector shows
download sizes. Each retry can inherit the run setting, pick a specific model or return to
automatic selection. History records the model reported by the worker.

With `SUBSYNC_VOSK_MODEL=auto`, Vosk uses the reference audio language from the selected
stream or the reference language override. The [catalog](src/voskModels.json) covers 19 languages.
English defaults to `en-us-0.22-lgraph`. Choose `small-en-us-0.15` for the previous English
default. Automatic selection ignores the exact old generated descriptor pointing to
`./vosk-model-small-en-us-0.15` and leaves it on disk. Other custom descriptors take priority
in automatic mode. When selecting audio automatically, Vosk prefers dialogue
tracks with a catalog model or an installed custom model. Pinning a model
prefers tracks in that model's language even with a configured reference
language. Relative model paths resolve from the descriptor directory. Custom
models need a nonempty acoustic model, feature configuration and decoding
graph in the standard or legacy layout. Explicit stream selections take
priority. If no compatible track is available, a mismatched model fails that attempt. Languages outside the
catalog require a custom descriptor or a different speech backend.

The installer checks the ZIP and the complete list of extracted file hashes against
separate SHA-256 digests in the catalog. Each use checks the cached manifest and model
files under `/app/data/subsync/assets/speech/vosk/`. When refreshing the catalog, compute
`manifestSha256` with `vosk_manifest_digest` on the verified model's relative paths and
file hashes.

Repairs stage a complete model alongside the live copy, preserve local additions and
publish both files and metadata in one directory exchange. Allow space for the ZIP,
the live model and the staged copy. The Docker image includes GNU `mv` with `--exchange`
support. If the filesystem cannot exchange directories, repair stops with the live
copy intact. After the exchange, the installer moves local additions from the previous
directory without overwriting newer files. If a repair is interrupted or two versions
conflict, check `.recovered-*/old/` under the cache directory for preserved files.
On the next Vosk preparation, cleanup identifies unpublished copies by
their staging marker and directory identity. It removes only model files matching
the pinned manifest and preserves local additions and edits. If a staged file or its
manifest is busy, the next Vosk preparation retries cleanup only for the
recorded files. Recovery tracks inode, size and modification time across ownership
changes and interrupted retries, then verifies file contents before deletion.
When the filesystem reports
that leases are unsupported, cleanup retains the files without retrying. Malformed recovery manifests are left
for manual review. Cleanup errors are logged
and do not prevent loading a healthy model. After an interrupted cleanup or a
conflict, also check `.recovered-*/.checking-*/`. Cleanup discards empty or malformed JSON
retry records without deleting the recovered model files. Unmarked recovery
directories are left intact for manual review.
Increase the container memory limit before using the multi-gigabyte English models.

For a custom model, place the files and JSON descriptors
in the persistent `/app/data/subsync/assets/speech`
directory. Name each descriptor for the **reference audio language**, using SubSync's
three-letter code. For English, use one of these files:

- `eng.vosk.speech` with `{"vosk":{"model":"./my-english-model"}}`.
  Extract the Vosk model into the named directory beside the descriptor.
- `eng.whisper.speech` with `{"whisper":{"model":"./ggml-base.bin"}}`.
  Place the whisper.cpp model file beside the descriptor. A multilingual model
  can be shared by descriptors for several languages. On x86-64, the bundled
  Whisper build uses AVX2, BMI2, FMA, and F16C.

Choose the speech backend in the dashboard's run settings or set
`SUBSYNC_SPEECH_ENGINE=vosk` or `SUBSYNC_SPEECH_ENGINE=whisper` for scheduled runs.

### Vulkan acceleration for Whisper

The image includes the Vulkan loader (`libvulkan.so.1`), Mesa Vulkan drivers
(including AMD RADV and Intel drivers), their ICD files, and the shared
`libggml-vulkan.so` backend. The host supplies the kernel GPU driver and its
`/dev/dri/renderD*` device. Vosk uses CPU-only OpenBLAS. PocketSphinx also uses CPU.

Startup logs show the configured run, engine, and service settings. When Vulkan
is enabled for Whisper, they also show render-node access
and the devices the shared Vulkan backend can see.

Vulkan Whisper uses one decoder worker per file. File-level concurrency is
controlled separately by `MAX_CONCURRENT_SYNC_TASKS` or the run settings.

1. Pass the GPU's render node into the container. For Docker, use
   `--device=/dev/dri/renderD128` with the actual host device path. In Unraid,
   add it as a **Device** mapping. The sample Compose file has a commented
   `devices` entry.
2. Recreate the container. Both engines detect Vulkan automatically. Select Whisper in the
   WebUI or set `SUBSYNC_SPEECH_ENGINE=whisper` for scheduled runs.
3. Run a sync and check the engine log. A line such as `using Vulkan0 backend`
   confirms Vulkan was selected. Check the device name in the same log to
   confirm it is your GPU. If Whisper reports `no GPU found`, it runs on CPU.

### Subtitle timing

In **Run settings**, enter a delay from −5000 to +5000 ms under each engine.
Enter `+250` or `250` to show subtitles 250 ms later, or `-250` to show them 250 ms earlier. SubSync has separate Whisper, Vosk and
PocketSphinx delays. Retry attempts can override both delay and calibration.
An explicit delay (including zero) takes priority over automatic correction.
Use **Force run** to regenerate existing results after changing these settings.

For ffsubsync, ALASS and autosubsync, the engine and calibration use the
same audio track. Automatic selection excludes tracks flagged as commentary
when other audio is available. Among eligible tracks the app prefers a
language match when enabled, then the default track, then the first track. Multi-track files and files with a delayed audio start use a
temporary mono FLAC reference that preserves timing. For ffsubsync, the
reference also includes supported embedded text subtitles. Allow extra processing
time and disk space beside the subtitle.

Whisper plans its audio samples from the source subtitle timings. SubSync's
effort setting and minimum match count determine the target number of lines.
The decoder samples across the timeline and uses longer sections where
lines are farther apart. With one worker (including Vulkan), it releases
each decoder before starting the next section. Multiple workers keep their
own portions of the timeline.

If the source has too few lines to sample reliably, SubSync uses its
normal search. A failed seek or an inconclusive fit can trigger a second
search and add processing time.

With **Auto-calibrate** enabled (the default), leave **Whisper Delay** blank
to correct timing locally. An explicit delay, including zero, disables local
corrections. Positive values move subtitles later.

Whisper measures the change in audio power around each detected speech
start. The median change across the track sets the reference level for
distinguishing speech from background sound. The median cue duration,
spacing between lines and spacing between strong speech starts determine
how far to search for matches and where the timing can change.

The search groups cues into whole-minute intervals sized by the number
and spacing of cues. It compares recurring offsets with the timing already
in use and checks whether nearby volume rises support a change. A single
sound cannot move an entire passage. The app can use embedded PGS timing
as a second check when available. Without it, the same decoded audio
provides both speech activity and volume changes. For an isolated start
with sustained speech, the app compares voice activity, the jump in power
and the change in average log energy. Small corrections stop at the nearest
edge of the interval spanned by those measurements.

Without PGS, Whisper also checks isolated corrections against nearby
dialogue. The cue being checked cannot vote for itself. A majority of
nearby lines after pauses must support the proposed timing. A large jump
is reversed only if the alternative also wins across the surrounding lines.
For smaller leads, a clear volume rise can move the start later, leaving
a margin based on the average timing error of the matching lines.

The audio scan also runs a stricter voice detector on the same samples.
When the first detector reacts to a brief sound, the stricter detector
and an isolated volume rise can identify a later start. The correction
retains the typical lead measured for that track. A strong earlier start
can also be confirmed this way when the next line gives no timing clue.

For individual lines, at least ten isolated strong matches are needed to
estimate the usual spread of timing errors. The 90th percentile identifies
unusually large offsets and the median estimates a typical lead. A weak
sound followed by a stronger phrase is checked against the local background
and intervening speech. Reading-time and overlap checks limit how far a cue
can move. These checks do not require another recognition pass.

Reports show the median correction and range. The audio scan is
limited to 60 seconds of processing time. If it fails, engine timings remain.

For other engines, calibration compares cue starts after pauses with WebRTC voice activity
in up to five minutes of reference audio near the first cue. It uses the median
gap when at least half the sampled cues have unambiguous matches within
±750 ms, and at least six matches representing 70% or more of the pairs fall
within 150 ms of the median. If calibration
is off or inconclusive, a blank delay leaves timestamps unchanged.

File details and JSON reports show the applied delay and, when available,
the estimated speech gap before and after the shift. The latter is calculated
from the same matches. Music, dubbing and overlapping speech can mislead
the detector. A single shift preserves cue durations and spacing, stops at
zero for the earliest cue and carries over to translations.

### Temporary run settings

Use **Configure full run** or **Scan specific path** to choose engines, file concurrency,
engine timeouts, and per-engine tuning. During a run, **Edit run settings**
applies tuning changes to files still in the queue. Selected paths, engines,
force mode, and concurrency are set at launch. Blank fields use the configured
defaults. Scheduled runs keep their configured defaults.

In **Scan specific path**, a single configured root opens automatically. Large folders
show 100 entries at a time. Type in the folder filter to search all its direct
children or click **Show more**. Click **+** beside folders or individual source SRTs,
then **Choose engines and settings**. Both this and **Configure full run** open
the engine selector before scanning.
You can mix both. Each subtitle runs once, even when its folder is also selected.
Explicit file selections bypass the folder language filter. Excluded paths and
generated subtitles remain excluded.

Set **Force run (replace existing outputs)** to **Yes** to rerun the selected engines
even if outputs exist, fingerprints match, or repeated failures caused a skip.
Force runs disable orphan quarantine, even when `DELETE_ORPHANED_SRT=true`.
They also regenerate the selected translation. Each validated result replaces
its previous output atomically. Failed attempts leave the prior output in place.
Force defaults to **No** on each new run. Original replacement still follows
`REPLACE_ORIGINAL_SUBTITLE`. Both GPU settings apply to the container.

Under **subsync**, choose **Translate to** to save a translated copy of the synced
subtitle, for example `Episode.en.subsync.ro.srt` for Romanian. The language now
follows the engine suffix to keep translations distinct from synced files such
as `Episode.en.ro.subsync.srt`. Older files are not automatically renamed because
they may belong to another source. Translation is off
by default and works with existing SubSync outputs too. Google is the default
provider and requires no API key. Set `DEEPL_AUTH_KEY` in the container environment
to enable DeepL in the provider selector. The selected provider receives the
subtitle text. Translation keeps the synced timestamps and saves a separate SRT.
The dashboard reports sync and translation separately. A failed translation marks
the file as failed and keeps the synced SRT. Run again with the same target to
retry translation without repeating synchronization. SQLite keeps a fingerprint
of the synced subtitle and records pending retries across restarts. A retry
preserves manual edits to a previous translation. If original replacement was
pending, it finishes only when the original, sync output and video still match.
Retrying with replacement disabled cancels that pending replacement.

All four engines stage new output beside the destination, validate SRT cues, then
publish with a hard link by default. The media filesystem must support hard links. Empty
outputs can be regenerated. Existing nonempty outputs are preserved unless force mode is enabled. By default any failed engine marks the file as failed. Fallback mode stops after the first successful sync.

### Preview, fallback and quality checks

- **Preview** lists planned actions using the selected paths and settings. It performs discovery and fingerprint checks without launching engines, writing results, moving subtitles or recording a run. Fallback attempts and translation refreshes depend on runtime results. Starting a run scans again.
- **Automatic retry sequence** lets you add, duplicate, reorder or remove up to 16 attempts per file. For example, try FFsubsync with defaults, duplicate it and enable GSS, then add ALASS with splitting disabled. Blank fields inherit run settings. Each attempt can override engine options, timeout, audio matching and maximum shift. Force, concurrency and translation target apply to the whole run.
- A failed sync or rejected output advances to the next attempt. A successful sync or reusable result stops the sequence. Use force to bypass existing results. Translation runs only with SubSync and a translation failure does not restart synchronization. Repeated failures of one engine count once per file toward the automatic pause.
- Preview the order before starting. The sequence is locked during processing. Expand **Retry sequence** in file history to see settings, outcomes and timings. **Retry failed** and **Resume** reuse the saved sequence.
- **Try engines in order until one succeeds** is off by default. Choose a first engine and check the alternatives. Remaining engines follow the displayed order. Existing results count unless force is enabled. A translation failure remains visible even when synchronization succeeded. Multiple engines still disable original replacement.
- **Match audio to subtitle language** enables language matching across all four engines. SubSync uses the selected absolute stream directly. Explicit stream selection takes priority. The other engines receive a temporary single-track Matroska audio file when a matching track is found in a multi-track container. Allow disk space for that stream. With this setting blank, SubSync matches when probing metadata and the other engines keep their defaults.
- All four engines validate SRT before recognition. Per-run options control removal of empty or formatting-only cues, invisible character cleanup, and repairs to numbering, timestamp formatting and missing separators. Repairs use a temporary UTF-8 copy and preserve the original even with replacement enabled. Invalid timing or no remaining dialogue stops retries for that file.
- Choose **Subtitle health scan** for a read-only check, or **Repair only** to save changed files beside originals as `.repaired.srt`. Neither requires video. Both include previously synced inputs and all languages within the selected scope, excluding generated outputs. Existing repaired copies are never overwritten.
- Open file details or download **History → Report** (JSON) for repair counts, up to 20 cue references per issue, overlaps, exact duplicates, out-of-order cues and possible language mismatches. Detection samples common words in 11 languages. Warnings never rename files or change timing. Reports may contain local paths and subtitle excerpts.
- Sync details show measured shifts and drift. When SubSync reports fit statistics, the default minimum is 3 points and 0.90 correlation. Adjust either per run or attempt. A weak fit rejects the staged output and allows the next configured fallback. Engines without fit statistics still undergo timing checks.
- Every new SRT must preserve the cue count of the input used for synchronization. The default maximum shift is 120 seconds per timestamp, adjustable in run settings. The check rejects cue duration changes over both one second and 50%, and offset drift over both five seconds and 5% of the subtitle span. These conservative checks can reject legitimate edits or frame-rate conversions. A translated SRT must preserve every start and end timestamp exactly.

### Recovery and monitoring

**Stop** and **Skip** terminate active engine processes and block pending publication. Already published files remain on disk. A file error is reported separately so other workers can continue.

To restore a quarantined subtitle, find the `.subsync-orphan-XXXXXX` directory in the original folder using the run log. Move the desired files back after restoring the video. Quarantine directories are excluded from scans and are never automatically purged.

**Retry failed** starts a run for failed files still on disk, using the saved settings and bypassing the repeated-failure pause. **Choose engines** opens settings for a single file. In history, **Resume** queues only pending and in-progress files from an interrupted run. Saved force settings also apply to retries and resumes. Current scan roots and exclusions still apply. Explicitly stopped runs do not auto-resume.

Enable `RESUME_INTERRUPTED=true` to resume the latest interrupted run at server startup. This defaults to off. Recovery requires the SQLite database and a recorded file queue. A scan interrupted before queue creation must be started again.

The dashboard samples system CPU, RAM, GPU utilization and active worker counts every three seconds. Values reflect the host resources visible to the server. GPU readings require readable DRM `gpu_busy_percent` counters or `nvidia-smi`. The finish estimate uses measured engine durations per file, remaining files and concurrency.

### Engine timeouts

| Variable                 | Default   | Description                                                                                                        |
| :----------------------- | :-------- | :----------------------------------------------------------------------------------------------------------------- |
| `SYNC_ENGINE_TIMEOUT_MS` | `1800000` | Engine timeout in **milliseconds**: 30 minutes by default.                                                         |
| `SYNC_TIMEOUT`           | _(unset)_ | Alternative timeout in positive integer **seconds**. A valid value takes precedence over `SYNC_ENGINE_TIMEOUT_MS`. |

Use one timeout variable to avoid ambiguity. For example,
`SYNC_ENGINE_TIMEOUT_MS=3600000` or `SYNC_TIMEOUT=3600` allows one hour. SubSync's
budget includes startup queueing, audio metadata probing and waiting for its cache lock, so allow
time for first-use asset downloads and queued invocations.

### Web server and Docker runtime

The entrypoint checks storage access as the application user on every startup, even
when ownership changes succeed. It tests the data, SubSync, database and log directories
and checks read/write access to existing SQLite files. With SubSync enabled, it also
tests the assets and speech directories and the configured Vosk or Whisper cache.
Invalid UID or GID settings still stop startup.

| Variable           | Image/application default           | Description                                                                                                                                                                         |
| :----------------- | :---------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEB_PORT`         | `3000`                              | Internal HTTP/WebSocket port. Update the Compose port mapping if this changes.                                                                                                      |
| `WEB_HOST`         | `0.0.0.0`                           | Listen address inside the container. Docker sets 0.0.0.0 for published ports. Outside Docker the default is loopback.                                                                                                   |
| `PUID`             | `1000`                              | UID used by the application for mounted files. Startup stops if either ID is invalid or cannot be applied.                                                                 |
| `PGID`             | `1000`                              | GID used by the application. Compose defaults to 100. Use decimal IDs without leading zeros.                                                       |
| `TZ`               | _(not explicitly set by the image)_ | Container timezone for cron and timestamps, e.g. `Europe/Bucharest`. The Compose example sets `Europe/Rome`.                                                                        |
| `NODE_OPTIONS`     | `--max-old-space-size=512`          | Node.js options; this default limits its JavaScript heap to 512 MiB. Python, FFmpeg, and native engine memory are separate from the Node heap.                                      |
| `PYTHONUNBUFFERED` | `1`                                 | Enables unbuffered Python output for streamed engine logs.                                                                                                                          |
| `PYTHONWARNINGS`   | `ignore::UserWarning`               | Python warning filter inherited by engine processes.                                                                                                                                |
| `PATH`             | _(image executable search path)_    | The image prefixes `/opt/subsync/bin`, `/opt/ffsubsync/bin`, then `/opt/autosubsync/bin`. Preserve SubSync's first position: ffsubsync also provides an executable named `subsync`. |

### Database, logs, and retention

| Variable                           | Default                        | Description                                                                                                                                  |
| :--------------------------------- | :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB_PATH`                          | `/app/data/subsyncarr-plus.db` | SQLite database location. Run-log files are stored in a sibling `logs/` directory; persist the parent directory.                             |
| `LOG_BUFFER_SIZE`                  | `1000`                         | Maximum entries in the engine's in-memory run-log ring. Per-file log buffers and the dashboard's live-output view have separate bounds.      |
| `RETENTION_KEEP_RUNS_DAYS`         | `30`                           | Age limit for database run/file-result records and external `.log` files. Run records use their start time; log files use modification time. |
| `RETENTION_TRIM_LOGS_DAYS`         | `7`                            | Age threshold for trimming the legacy `runs.logs` database field. Current external run-log files are retained until the keep-runs age limit. |
| `RETENTION_MAX_LOG_SIZE`           | `10000`                        | Characters retained from old legacy database log text before appending a trim marker. This does not cap external log-file size.              |
| `RETENTION_CLEANUP_INTERVAL_HOURS` | `24`                           | Interval between cleanup passes. An initial cleanup also runs about five seconds after server startup.                                       |

The periodic cleanup also removes missing-file fingerprints, failure tracking and
translation history after two missing observations separated by at least
`RETENTION_KEEP_RUNS_DAYS`. A missing or unreadable parent directory defers
cleanup to protect records for offline media. Cleanup never removes media.

### Docker build arguments

`FFSUBSYNC_COMMIT`, `AUTOSUBSYNC_COMMIT`, `ALASS_COMMIT`, and `SUBSYNC_COMMIT`
select engine source revisions **at image build time**. Their defaults are the
full SHAs in the [Git source builds](#git-source-builds) table. Pass an override
using `--build-arg`; for example, to rebuild with the currently documented SubSync
revision:

```bash
docker compose build \
  --build-arg SUBSYNC_COMMIT=1ff7bc91b87fe6644250323b8add790f8a9df2f2 \
  subsyncarr
docker compose up -d
```

Use a different full commit SHA to refresh that engine. Inspect
`/app/engine-sources.json` or the `io.subsyncarr.<engine>.revision` image labels
to identify the installed source revisions.

### Host-side Compose variables

The repository's supplied `docker-compose.yaml` also expands these host-side
variables from your shell or a `.env` file beside the Compose file:

| Variable         | Default                                | Description                                                                                           |
| :--------------- | :------------------------------------- | :---------------------------------------------------------------------------------------------------- |
| `DATA`           | _(required for supplied volume paths)_ | Host base directory containing `Multimedia/Film` and `Multimedia/Serie Tv`.                           |
| `DOCKER_APPDATA` | _(required for supplied volume paths)_ | Host parent directory of the persistent `subsyncarr` data directory.                                  |
| `PUID`           | `1000`                                 | Passed into the container as its application UID.                                                     |
| `PGID`           | `100`                                  | Passed into the container as its application GID; this Compose fallback overrides the image's `1000`. |
| `TZ`             | `Europe/Rome`                          | Passed into the container as its timezone.                                                            |

For example, adapt these host paths and IDs to your installation:

```dotenv
DATA=/mnt/storage
DOCKER_APPDATA=/mnt/appdata
PUID=1000
PGID=1000
TZ=Europe/Bucharest
```

The Quick Start example uses explicit host paths instead; either form maps the
same container paths used by `SCAN_PATHS` and `DB_PATH`.

---

## 🖥️ Web UI Guide

The dashboard presents run status and engine details together:

1. **Overview and controls**: Connection status, update age, persistent light/dark
   theme, **Configure full run**, **Scan specific path**, and **Stop run**. The folder
   picker supports selecting multiple folders and individual source SRT files.
2. **Run summary**: Files to process, active/queued files, completed/skipped/failed
   counts, and run duration. Files to process excludes pre-synchronized files;
   skipped includes them. Discovery has its own state, and the latest historical
   run is restored when the server is idle.
3. **Active run**: Compact file rows show the current engine, individual engine
   results, **Log**, and **Skip**. **Engine time** is the sum of reported engine
   durations, excluding unfinished work; run duration measures elapsed run time.
   The progress bar counts engine tasks and excludes file-level pre-sync markers.
   **Full log** opens the stored run log. Combined **Live output** can be paused
   while incoming output continues to be buffered.
4. **Library and engines**: Configured folders, excluded paths, next scheduled
   scan, and separate pass/fail/skip totals for the selected engines. Engine chips
   use **F** = ffsubsync, **Au** = autosubsync, **Al** = alass, and **S** = subsync.
   Hover a chip for its message and reported duration; a circuit-breaker skip has
   a reset action.
5. **Recent file results**: Search full subtitle paths, filter by status, and
   inspect file logs with captured stdout/stderr. **Clear list** hides finished
   rows without deleting subtitle files or resetting run totals.
6. **Run history**: Start time, status, file counts, all four engine columns,
   duration, and run logs. Nonzero result counts open category details. Engine
   columns display passed/failed counts, with skipped counts in the tooltip.

On narrow screens, panels stack and wide tables scroll horizontally. Missing
historical details are marked unavailable, and a lost live connection displays
a stale-data notice while reconnecting.

---

## 📁 Recommended Media Organization

```txt
/movies
├── The Old Man and the Gun (2018) {imdb-tt2837574}/
│   ├── The Old Man and the Gun (2018).mkv
│   ├── The Old Man and the Gun (2018).it.forced.srt          # Original subtitle
│   ├── The Old Man and the Gun (2018).it.forced.ffsubsync.srt # Synced copy
│   └── The Old Man and the Gun (2018).it.forced.alass.srt     # Synced copy

/tv
└── American Ninja Warrior (2009)/
    ├── American Ninja Warrior (2009) - S00E20.mkv
    ├── American Ninja Warrior (2009) - 00x20 - Celebrity.en.srt          # Original
    ├── American Ninja Warrior (2009) - 00x20 - Celebrity.en.ffsubsync.srt # Synced
    └── American Ninja Warrior (2009) - 00x20 - Celebrity.en.alass.srt     # Synced
```

---

## 📄 License

Open-source under the original project license. Maintained at [https://github.com/Jorman/SubSyncArr-Ng](https://github.com/Jorman/SubSyncArr-Ng).
