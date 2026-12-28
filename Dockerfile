# Latest upstream default-branch commits checked on 2026-11-28.
# Override individual commits with --build-arg when refreshing the source snapshot.
ARG FFSUBSYNC_COMMIT=de310ac6944b8260431a48ee741e7063cec49b0f
ARG AUTOSUBSYNC_COMMIT=50a5b547e710ae53aba39d4b8bf2ce3e07002ab3
ARG ALASS_COMMIT=874f02d9577182752a0f969b6d6b98fd65bdf1fc
ARG SUBSYNC_COMMIT=1ff7bc91b87fe6644250323b8add790f8a9df2f2

FROM alpine:3.24 AS build-base
RUN apk add --no-cache bash build-base ca-certificates curl git linux-headers pkgconf python3 python3-dev py3-pip

FROM build-base AS vosk-builder
RUN apk add --no-cache autoconf automake libtool cmake findutils coreutils tar
COPY assets/subsync/build-vosk.sh /tmp/build-vosk.sh
ARG VOSK_BUILD_JOBS=4
RUN sh /tmp/build-vosk.sh

FROM build-base AS whisper-builder
RUN apk add --no-cache cmake shaderc vulkan-headers vulkan-loader-dev
RUN mkdir -p /opt/engine-licenses
# Alpine Vulkan-Hpp requires named setters for the queue and extension lists.
# v1.8.4, verified against commit 9386f239401074690479731c1e41683fbbeac557.
RUN curl -fsSL --retry 3 --retry-all-errors https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.8.4 -o /tmp/whisper.tar.gz \
    && echo 'b26f30e52c095ccb75da40b168437736605eb280de57381887bf9e2b65f31e66  /tmp/whisper.tar.gz' | sha256sum -c - \
    && mkdir /tmp/whisper \
    && tar -xf /tmp/whisper.tar.gz --strip-components=1 -C /tmp/whisper \
    && sed -i '/device_create_info = {/,/^        };/c\        device_create_info.setQueueCreateInfos(device_queue_create_infos).setPEnabledExtensionNames(device_extensions);' /tmp/whisper/ggml/src/ggml-vulkan/ggml-vulkan.cpp \
    && cmake -S /tmp/whisper -B /tmp/whisper-build -DCMAKE_BUILD_TYPE=Release \
       -DCMAKE_INSTALL_PREFIX=/opt/speech -DCMAKE_INSTALL_LIBDIR=lib -DGGML_NATIVE=OFF \
       -DGGML_VULKAN=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=OFF -DWHISPER_BUILD_SERVER=OFF \
    && cmake --build /tmp/whisper-build --parallel 4 \
    && cmake --install /tmp/whisper-build \
    && cp /tmp/whisper/LICENSE /opt/engine-licenses/whisper.cpp.txt

FROM build-base AS pocketsphinx-builder
RUN apk add --no-cache cmake
RUN curl -fsSL --retry 3 https://files.pythonhosted.org/packages/61/e7/13e0e787ff467218de880310d79cba14424f13b87171ac44af0bde1e428c/pocketsphinx-5.1.1.tar.gz -o /tmp/ps.tar.gz \
    && echo '675778b309a22dfc9b7d37f7621976bba491d2a5f8c59696bd77fd6d07271355  /tmp/ps.tar.gz' | sha256sum -c - \
    && mkdir /tmp/ps \
    && tar -xf /tmp/ps.tar.gz --strip-components=1 -C /tmp/ps \
    && cmake -S /tmp/ps -B /tmp/ps-build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON \
        -DCMAKE_INSTALL_PREFIX=/opt/speech -DCMAKE_INSTALL_LIBDIR=lib -DBUILD_TESTING=OFF \
    && cmake --build /tmp/ps-build --parallel 4 --target pocketsphinx \
    && cmake -DCMAKE_INSTALL_LOCAL_ONLY=ON -P /tmp/ps-build/cmake_install.cmake \
    && install -Dm644 /tmp/ps/LICENSE /opt/engine-licenses/pocketsphinx.txt

# === Python engine source builds ===
FROM build-base AS subsync-builder
ARG SUBSYNC_COMMIT
RUN apk add --no-cache ffmpeg-dev vulkan-loader libgomp
ENV PKG_CONFIG_PATH=/opt/speech/lib/pkgconfig LD_LIBRARY_PATH=/opt/speech/lib
COPY --from=pocketsphinx-builder /opt/speech /opt/speech
COPY --from=pocketsphinx-builder /opt/engine-licenses /opt/engine-licenses
COPY --from=whisper-builder /opt/speech /opt/speech
COPY --from=whisper-builder /opt/engine-licenses /opt/engine-licenses
COPY --from=vosk-builder /opt/speech /opt/speech
COPY --from=vosk-builder /opt/engine-licenses /opt/engine-licenses
# The fork has no assets release; use its working upstream fallback directly.
COPY assets/subsync/config.py.template /tmp/subsync-config.py.template
COPY assets/subsync/ffmpeg-9.patch /tmp/subsync-ffmpeg-9.patch
COPY assets/subsync/speech-backends.patch /tmp/subsync-speech-backends.patch
COPY assets/subsync/pocketsphinx-5.patch /tmp/pocketsphinx-5.patch
RUN git init /tmp/subsync \
    && git -C /tmp/subsync remote add origin https://github.com/neck0l/subsync.git \
    && git -C /tmp/subsync fetch --depth 1 origin "$SUBSYNC_COMMIT" \
    && git -C /tmp/subsync checkout --detach FETCH_HEAD \
    && test "$(git -C /tmp/subsync rev-parse HEAD)" = "$SUBSYNC_COMMIT" \
    && git -C /tmp/subsync apply /tmp/subsync-ffmpeg-9.patch /tmp/subsync-speech-backends.patch /tmp/pocketsphinx-5.patch \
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
RUN apk add --no-cache cargo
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
RUN apk add --no-cache nodejs-current npm
WORKDIR /app
COPY package*.json ./
ENV HUSKY=0
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev
COPY public ./public

# === Runtime ===
FROM alpine:3.24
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

RUN apk add --no-cache nodejs-current icu-data-full python3 ffmpeg libsndfile libgomp vulkan-loader \
        mesa-vulkan-ati mesa-vulkan-intel mesa-vulkan-nouveau mesa-vulkan-swrast \
        util-linux shadow gosu ca-certificates tzdata coreutils \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node \
    && ffmpeg -version && ffprobe -version

ENV LD_LIBRARY_PATH=/opt/speech/lib HOME=/home/node
COPY --from=subsync-builder /opt/speech/lib/*.so* /opt/speech/lib/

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
RUN node -e "require('better-sqlite3')(':memory:').close()" \
    && command -v getent && command -v gosu && command -v usermod \
    && chmod +x /usr/local/bin/ffprobe \
    && python3 -c 'import json,sys; names=("ffsubsync","autosubsync","alass","subsync"); json.dump(dict(zip(names,sys.argv[1:])),open("/app/engine-sources.json","w"),indent=2)' \
       "$FFSUBSYNC_COMMIT" "$AUTOSUBSYNC_COMMIT" "$ALASS_COMMIT" "$SUBSYNC_COMMIT" \
    && mkdir -p /app/data/subsync /home/node/.config \
    && ln -s /app/data/subsync /home/node/.config/subsync \
    && chown -R node:node /app/data /home/node/.config \
    && ffsubsync --help >/dev/null \
    && autosubsync --help >/dev/null \
    && alass --help >/dev/null \
    && /opt/subsync/bin/python -c 'import gizmo; gizmo.SpeechRecognition().setParam("-samprate", "16000"); gizmo.VoskSpeechRecognition(); gizmo.WhisperSpeechRecognition()' \
    && subsync --cli --help >/dev/null

COPY entrypoint.sh /entrypoint.sh
RUN sed -i 's/\r$//' /entrypoint.sh && chmod +x /entrypoint.sh
EXPOSE 3000
USER root
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "--optimize-for-size", "dist/index-server.js"]
