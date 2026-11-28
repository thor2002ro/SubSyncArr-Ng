# Latest upstream default-branch commits checked on 2026-11-28.
# Override individual commits with --build-arg when refreshing the source snapshot.
ARG FFSUBSYNC_COMMIT=de310ac6944b8260431a48ee741e7063cec49b0f
ARG AUTOSUBSYNC_COMMIT=50a5b547e710ae53aba39d4b8bf2ce3e07002ab3
ARG ALASS_COMMIT=874f02d9577182752a0f969b6d6b98fd65bdf1fc
ARG SUBSYNC_COMMIT=1ff7bc91b87fe6644250323b8add790f8a9df2f2

# === Shared build tools, installed once for all engine and application builds ===
FROM rust:1.100-trixie AS rust-toolchain

FROM node:26.13.1-trixie AS build-base

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip python3-venv python3-dev build-essential git pkg-config \
    && rm -rf /var/lib/apt/lists/*

# === Prebuilt FFmpeg CLI, headers, and shared libraries ===
FROM build-base AS ffmpeg-dist
# Monthly builds are retained longer than daily builds. Pin both release assets.
RUN case "$(dpkg --print-architecture)" in \
      amd64) platform=linux64; digest=90a42a7d9689c031beacc3d03b139fd8243351d616988e8a74188df949fe5d08 ;; \
      arm64) platform=linuxarm64; digest=d0a01c8a3c2e31f8613b42c2f7190869e2b87bb3044748702ec4fef71c0bd1b9 ;; \
      *) echo "Prebuilt FFmpeg requires amd64 or arm64" >&2; exit 1 ;; \
    esac \
    && asset="ffmpeg-n9.0.2-39-g7adfbe40dc-$platform-gpl-shared-9.0.tar.xz" \
    && url="https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/$asset" \
    && curl -fsSL --retry 3 --retry-all-errors "$url" -o /tmp/ffmpeg.tar.xz \
    && echo "$digest  /tmp/ffmpeg.tar.xz" | sha256sum -c - \
    && mkdir -p /opt/ffmpeg \
    && tar -xJf /tmp/ffmpeg.tar.xz --strip-components=1 -C /opt/ffmpeg \
    && rm /tmp/ffmpeg.tar.xz

# === Native speech libraries ===
FROM build-base AS speech-builder
RUN apt-get update && apt-get install -y --no-install-recommends cmake glslc libvulkan-dev \
    && rm -rf /var/lib/apt/lists/*
RUN case "$(dpkg --print-architecture)" in \
      amd64) wheel=fc/ca/83398cfcd557360a3d7b2d732aee1c5f6999f68618d1645f38d53e14c9ff/vosk-0.3.45-py3-none-manylinux_2_12_x86_64.manylinux2010_x86_64.whl; digest=25e025093c4399d7278f543568ed8cc5460ac3a4bf48c23673ace1e25d26619f ;; \
      arm64) wheel=a4/23/3130a69fa0bf4f5566a52e415c18cd854bf561547bb6505666a6eb1bb625/vosk-0.3.45-py3-none-manylinux2014_aarch64.whl; digest=54efb47dd890e544e9e20f0316413acec7f8680d04ec095c6140ab4e70262704 ;; \
      *) echo "Prebuilt Vosk requires amd64 or arm64" >&2; exit 1 ;; \
    esac \
    && curl -fsSL --retry 3 --retry-all-errors "https://files.pythonhosted.org/packages/$wheel" -o /tmp/vosk.whl \
    && echo "$digest  /tmp/vosk.whl" | sha256sum -c - \
    && mkdir -p /opt/speech/lib /opt/speech/include /opt/engine-licenses \
    && python3 -c 'from zipfile import ZipFile; from pathlib import Path; Path("/opt/speech/lib/libvosk.so").write_bytes(ZipFile("/tmp/vosk.whl").read("vosk/libvosk.so"))' \
    && rm /tmp/vosk.whl \
    && vosk_source=https://raw.githubusercontent.com/alphacep/vosk-api/cf2560c9f8a49d3d366b433fdabd78c518231bec \
    && curl -fsSL --retry 3 "$vosk_source/src/vosk_api.h" -o /opt/speech/include/vosk_api.h \
    && curl -fsSL --retry 3 "$vosk_source/COPYING" -o /opt/engine-licenses/vosk.txt \
    && printf '%s\n' \
       '4c96a346cb233c0dd2f9e84aa0d1e54bad05d738e14545f0f0227a1ee94f4261  /opt/speech/include/vosk_api.h' \
       'bb618af833c817ab01c1564bd3ec75ba4b4f9cf30910a4a2168e30a674ee8cc6  /opt/engine-licenses/vosk.txt' \
       | sha256sum -c -
# v1.8.4, verified against commit 9386f239401074690479731c1e41683fbbeac557.
RUN curl -fsSL --retry 3 --retry-all-errors https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.8.4 -o /tmp/whisper.tar.gz \
    && echo 'b26f30e52c095ccb75da40b168437736605eb280de57381887bf9e2b65f31e66  /tmp/whisper.tar.gz' | sha256sum -c - \
    && mkdir /tmp/whisper \
    && tar -xf /tmp/whisper.tar.gz --strip-components=1 -C /tmp/whisper \
    && cmake -S /tmp/whisper -B /tmp/whisper-build -DCMAKE_BUILD_TYPE=Release \
       -DCMAKE_INSTALL_PREFIX=/opt/speech -DCMAKE_INSTALL_LIBDIR=lib -DGGML_NATIVE=OFF \
       -DGGML_VULKAN=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=OFF -DWHISPER_BUILD_SERVER=OFF \
    && cmake --build /tmp/whisper-build --parallel 4 \
    && cmake --install /tmp/whisper-build \
    && cp /tmp/whisper/LICENSE /opt/engine-licenses/whisper.cpp.txt

# === Python engine source builds ===
FROM build-base AS subsync-builder
ARG SUBSYNC_COMMIT
COPY --from=ffmpeg-dist /opt/ffmpeg /opt/ffmpeg
COPY --from=speech-builder /opt/speech /opt/speech
COPY --from=speech-builder /opt/engine-licenses /opt/engine-licenses
ENV PKG_CONFIG_PATH=/opt/ffmpeg/lib/pkgconfig LD_LIBRARY_PATH=/opt/ffmpeg/lib:/opt/speech/lib
RUN apt-get update && apt-get install -y --no-install-recommends \
    libpocketsphinx-dev libsphinxbase-dev libvulkan1 libgomp1 \
    && rm -rf /var/lib/apt/lists/*
# The fork has no assets release; use its working upstream fallback directly.
COPY assets/subsync/config.py.template /tmp/subsync-config.py.template
COPY assets/subsync/ffmpeg-9.patch /tmp/subsync-ffmpeg-9.patch
COPY assets/subsync/speech-backends.patch /tmp/subsync-speech-backends.patch
RUN git init /tmp/subsync \
    && git -C /tmp/subsync remote add origin https://github.com/neck0l/subsync.git \
    && git -C /tmp/subsync fetch --depth 1 origin "$SUBSYNC_COMMIT" \
    && git -C /tmp/subsync checkout --detach FETCH_HEAD \
    && test "$(git -C /tmp/subsync rev-parse HEAD)" = "$SUBSYNC_COMMIT" \
    && git -C /tmp/subsync apply /tmp/subsync-ffmpeg-9.patch /tmp/subsync-speech-backends.patch \
    && cp /tmp/subsync-config.py.template /tmp/subsync/subsync/config.py.template \
    && python3 -m venv /opt/subsync \
    && WITH_VOSK=1 VOSK_DIR=/opt/speech WITH_WHISPER=1 WHISPER_DIR=/opt/speech \
       /opt/subsync/bin/pip install --no-cache-dir /tmp/subsync deep-translator==1.11.4 'deepl>=1.18,<2' \
    && /opt/subsync/bin/python -c 'from subsync import config; assert config.assetsurl == "https://github.com/sc0ty/subsync/releases/download/assets/assets.json"' \
    && /opt/subsync/bin/python -c 'import gizmo; assert all(hasattr(gizmo, name) for name in ("Demux", "SpeechRecognition", "VoskSpeechRecognition", "WhisperSpeechRecognition"))' \
    && /opt/subsync/bin/python -c 'from deep_translator import GoogleTranslator; import deepl' \
    && /opt/subsync/bin/subsync --cli --help \
    && mkdir -p /opt/engine-licenses \
    && cp /tmp/subsync/LICENSE /opt/engine-licenses/subsync.txt \
    && rm -rf /tmp/subsync /tmp/subsync-config.py.template

FROM build-base AS ffsubsync-builder
ARG FFSUBSYNC_COMMIT
RUN git init /tmp/ffsubsync \
    && git -C /tmp/ffsubsync remote add origin https://github.com/smacke/ffsubsync.git \
    && git -C /tmp/ffsubsync fetch --depth 1 origin "$FFSUBSYNC_COMMIT" \
    && git -C /tmp/ffsubsync checkout --detach FETCH_HEAD \
    && test "$(git -C /tmp/ffsubsync rev-parse HEAD)" = "$FFSUBSYNC_COMMIT" \
    && python3 -m venv /opt/ffsubsync \
    && /opt/ffsubsync/bin/pip install --no-cache-dir setuptools wheel \
    && /opt/ffsubsync/bin/pip install --no-cache-dir --no-build-isolation /tmp/ffsubsync \
    && /opt/ffsubsync/bin/ffsubsync --help \
    && mkdir -p /opt/engine-licenses \
    && cp /tmp/ffsubsync/LICENSE /opt/engine-licenses/ffsubsync.txt \
    && rm -rf /tmp/ffsubsync

# Upstream Git omits its pretrained weights. Bundle the upstream release's JSON
# model as data; all executable autosubsync code is built from the Git checkout.
FROM build-base AS autosubsync-builder
ARG AUTOSUBSYNC_COMMIT
COPY assets/autosubsync /tmp/autosubsync-model
RUN echo '783f1c9c6a53cb48585974691c992ad762fdbd58caf468716d20bc5915e44063  /tmp/autosubsync-model/trained-model.json' | sha256sum -c - \
    && git init /tmp/autosubsync \
    && git -C /tmp/autosubsync remote add origin https://github.com/oseiskar/autosubsync.git \
    && git -C /tmp/autosubsync fetch --depth 1 origin "$AUTOSUBSYNC_COMMIT" \
    && git -C /tmp/autosubsync checkout --detach FETCH_HEAD \
    && test "$(git -C /tmp/autosubsync rev-parse HEAD)" = "$AUTOSUBSYNC_COMMIT" \
    && cp /tmp/autosubsync-model/trained-model.json /tmp/autosubsync/trained-model.bin \
    && python3 -m venv /opt/autosubsync \
    && /opt/autosubsync/bin/pip install --no-cache-dir setuptools wheel \
    && /opt/autosubsync/bin/pip install --no-cache-dir --no-build-isolation /tmp/autosubsync \
    && /opt/autosubsync/bin/autosubsync --help \
    && /opt/autosubsync/bin/python -c 'from importlib.resources import files; from autosubsync.model import load; load(files("autosubsync").joinpath("../trained-model.bin"))' \
    && mkdir -p /opt/engine-licenses \
    && cp /tmp/autosubsync/LICENSE.txt /opt/engine-licenses/autosubsync.txt \
    && cp /tmp/autosubsync-model/LICENSE.txt /opt/engine-licenses/autosubsync-model.txt \
    && rm -rf /tmp/autosubsync /tmp/autosubsync-model

# === Native alass source build; target architecture follows Docker's platform ===
FROM build-base AS alass-builder
COPY --from=rust-toolchain /usr/local/cargo /usr/local/cargo
COPY --from=rust-toolchain /usr/local/rustup /usr/local/rustup
ENV CARGO_HOME=/usr/local/cargo
ENV RUSTUP_HOME=/usr/local/rustup
ENV PATH="/usr/local/cargo/bin:$PATH"
ARG ALASS_COMMIT
WORKDIR /src/alass
RUN git init . \
    && git remote add origin https://github.com/kaegi/alass.git \
    && git fetch --depth 1 origin "$ALASS_COMMIT" \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$ALASS_COMMIT" \
    && cargo build --locked --release --package alass-cli \
    && install -m 755 target/release/alass-cli /usr/local/bin/alass \
    && strip /usr/local/bin/alass \
    && /usr/local/bin/alass --help

# === Application build ===
FROM build-base AS builder
WORKDIR /app
COPY package*.json ./
ENV HUSKY=0
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev
COPY public ./public

# === Runtime ===
FROM node:26.13.1-trixie-slim
ARG FFSUBSYNC_COMMIT
ARG AUTOSUBSYNC_COMMIT
ARG ALASS_COMMIT
ARG SUBSYNC_COMMIT
LABEL io.subsyncarr.ffsubsync.revision="$FFSUBSYNC_COMMIT" \
      io.subsyncarr.autosubsync.revision="$AUTOSUBSYNC_COMMIT" \
      io.subsyncarr.alass.revision="$ALASS_COMMIT" \
      io.subsyncarr.subsync.revision="$SUBSYNC_COMMIT"

ENV PUID=1000
ENV PGID=1000
ENV WEB_HOST=0.0.0.0
ENV CRON_SCHEDULE="0 0 * * *"
ENV NODE_OPTIONS="--max-old-space-size=512"
# ffsubsync also installs a 'subsync' alias; the neck0l CLI must resolve first.
ENV PATH="/opt/subsync/bin:/opt/ffsubsync/bin:/opt/autosubsync/bin:$PATH"
ENV PYTHONWARNINGS="ignore::UserWarning"
ENV PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 libpocketsphinx3 libsphinxbase3t64 libsndfile1 libgomp1 libvulkan1 mesa-vulkan-drivers util-linux cron gosu ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=ffmpeg-dist /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe /opt/ffmpeg/bin/
COPY --from=ffmpeg-dist /opt/ffmpeg/LICENSE.txt /usr/local/share/licenses/engines/ffmpeg.txt
COPY --from=ffmpeg-dist /opt/ffmpeg/lib /opt/ffmpeg/lib
COPY --from=speech-builder /opt/speech/lib/*.so* /opt/speech/lib/
RUN printf '%s\n' /opt/ffmpeg/lib /opt/speech/lib > /etc/ld.so.conf.d/subsync-libraries.conf \
    && ldconfig \
    && ln -s /opt/ffmpeg/bin/ffmpeg /usr/bin/ffmpeg \
    && ln -s /opt/ffmpeg/bin/ffprobe /usr/bin/ffprobe \
    && ffmpeg -version \
    && ffprobe -version

WORKDIR /app
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=subsync-builder /opt/subsync /opt/subsync
COPY --from=ffsubsync-builder /opt/ffsubsync /opt/ffsubsync
COPY --from=autosubsync-builder /opt/autosubsync /opt/autosubsync
COPY --from=subsync-builder /opt/engine-licenses /usr/local/share/licenses/engines
COPY --from=ffsubsync-builder /opt/engine-licenses /usr/local/share/licenses/engines
COPY --from=autosubsync-builder /opt/engine-licenses /usr/local/share/licenses/engines
COPY --from=alass-builder /usr/local/bin/alass /usr/local/bin/alass
COPY --from=alass-builder /src/alass/LICENSE /usr/local/share/licenses/engines/alass.txt
COPY bin/ffprobe /usr/local/bin/ffprobe
RUN chmod +x /usr/local/bin/ffprobe \
    && python3 -c 'import json,sys; names=("ffsubsync","autosubsync","alass","subsync"); json.dump(dict(zip(names,sys.argv[1:])),open("/app/engine-sources.json","w"),indent=2)' \
       "$FFSUBSYNC_COMMIT" "$AUTOSUBSYNC_COMMIT" "$ALASS_COMMIT" "$SUBSYNC_COMMIT" \
    && mkdir -p /app/data/subsync /home/node/.config \
    && ln -s /app/data/subsync /home/node/.config/subsync \
    && chown -R node:node /app/data /home/node/.config \
    && ffsubsync --help >/dev/null \
    && autosubsync --help >/dev/null \
    && alass --help >/dev/null \
    && /opt/subsync/bin/python -c 'import gizmo; gizmo.SpeechRecognition(); gizmo.VoskSpeechRecognition(); gizmo.WhisperSpeechRecognition()' \
    && subsync --cli --help >/dev/null

COPY entrypoint.sh /entrypoint.sh
RUN sed -i 's/\r$//' /entrypoint.sh && chmod +x /entrypoint.sh
EXPOSE 3000
USER root
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "--optimize-for-size", "dist/index-server.js"]
