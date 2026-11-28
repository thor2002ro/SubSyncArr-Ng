"""Run SubSync concurrently while protecting its shared model cache."""
import fcntl
import hashlib
import json
import os
import sys
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile


WHISPER_MODEL = (
    'ggml-tiny-q5_1.bin',
    'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny-q5_1.bin',
    '818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7',
)
VOSK_MODEL = (
    'vosk-model-small-en-us-0.15',
    'https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip',
    '30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498',
)


def pending_models(engine, languages):
    from subsync import config

    speech_dir = Path(config.assetdir) / 'speech'
    for lang in sorted(languages, key=lambda code: code or ''):
        descriptor = speech_dir / f'{lang}.{engine}.speech' if lang else None
        if descriptor is not None and descriptor.exists():
            continue
        if engine == 'whisper':
            spec = WHISPER_MODEL
        elif engine == 'vosk' and lang == 'eng':
            spec = VOSK_MODEL
        else:
            continue
        target = speech_dir / spec[0]
        if descriptor is not None or not target.is_file():
            yield engine, target, descriptor, spec[1], spec[2]


def install_model(engine, target, descriptor, url, checksum):
    if descriptor is not None and descriptor.exists():
        return

    import requests

    target.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='.model-', dir=target.parent) as scratch:
        scratch = Path(scratch)
        available = (target / 'am' / 'final.mdl').is_file() if engine == 'vosk' else target.is_file()
        if not available:
            print(f'Downloading SubSync {engine} model {target.name}', file=sys.stderr, flush=True)
            archive = scratch / 'download'
            digest = hashlib.sha256()
            with requests.get(url, stream=True, timeout=(10, 30)) as response:
                response.raise_for_status()
                with archive.open('wb') as output:
                    for chunk in response.iter_content(1024 * 1024):
                        output.write(chunk)
                        digest.update(chunk)
            if digest.hexdigest() != checksum:
                raise RuntimeError(f'Checksum mismatch for {target.name}')
            if engine == 'vosk':
                with ZipFile(archive) as package:
                    package.extractall(scratch)
                archive = scratch / target.name
            archive.rename(target)
        if descriptor is not None:
            metadata = scratch / 'descriptor.json'
            metadata.write_text(json.dumps({engine: {'model': f'./{target.name}'}}), encoding='utf8')
            metadata.rename(descriptor)


def prepare_startup_models(lock_path):
    from subsync.data import languages

    engine = os.environ.get('SUBSYNC_SPEECH_ENGINE')
    enabled = {name.strip() for name in os.environ.get('INCLUDE_ENGINES', '').split(',')} - {''}
    if engine not in ('vosk', 'whisper') or (enabled and 'subsync' not in enabled):
        return 0
    configured_lang = os.environ.get('SUBSYNC_REF_LANG', '').strip().lower()
    lang = languages.get(code=configured_lang).code3 if configured_lang else None
    if engine == 'vosk' and not configured_lang:
        lang = 'eng'
    with Path(str(lock_path) + '.install').open('a') as install_lock:
        fcntl.flock(install_lock, fcntl.LOCK_EX)
        with lock_path.open('a') as cache_lock:
            fcntl.flock(cache_lock, fcntl.LOCK_EX)
            for model in pending_models(engine, {lang}):
                install_model(*model)
    return 0


def report_startup():
    settings = {
        'Run defaults': {
            'INCLUDE_ENGINES': 'ffsubsync,autosubsync,alass,subsync',
            'MAX_CONCURRENT_SYNC_TASKS': '1',
            'SCAN_PATHS': '/scan_dir',
            'EXCLUDE_PATHS': None,
            'SYNC_LANGUAGES': None,
            'SYNC_TIMEOUT': None,
            'SYNC_ENGINE_TIMEOUT_MS': None,
            'REPLACE_ORIGINAL_SUBTITLE': None,
            'DELETE_ORPHANED_SRT': None,
        },
        'Engine settings': {
            'SUBSYNC_SPEECH_ENGINE': 'sphinx',
            'SUBSYNC_JOBS': '1',
            'SUBSYNC_REF_LANG': None,
            'SUBSYNC_REF_STREAM': None,
            'SUBSYNC_SUB_LANG': None,
            'SUBSYNC_WHISPER_GPU': '0',
            'GGML_VK_VISIBLE_DEVICES': None,
            'AUTOSUBSYNC_PARALLELISM': None,
            'AUTOSUBSYNC_MAX_SHIFT_SECS': None,
            'AUTOSUBSYNC_SKIP_FORCED': None,
            'ALASS_EXTRA_ARGS': None,
            'ALASS_SUFFIX': None,
            'AUTOSUBSYNC_SUFFIX': None,
            'FFSUBSYNC_SUFFIX': None,
            'SUBSYNC_SUFFIX': None,
        },
        'Service settings': {
            key: None for key in (
                'WEB_HOST', 'WEB_PORT', 'CRON_SCHEDULE', 'TZ', 'DB_PATH', 'NODE_OPTIONS',
                'LOG_BUFFER_SIZE', 'RETENTION_KEEP_RUNS_DAYS', 'RETENTION_TRIM_LOGS_DAYS',
                'RETENTION_MAX_LOG_SIZE', 'RETENTION_CLEANUP_INTERVAL_HOURS',
                'FFSUBSYNC_PYTHON', 'SUBSYNC_PYTHON', 'SUBSYNC_FFPROBE_PATH', 'SUBSYNC_LOCK_PATH',
            )
        },
    }
    for title, options in settings.items():
        values = {key: os.environ.get(key) or default for key, default in options.items()}
        print(f'{title}: {json.dumps({key: value for key, value in values.items() if value is not None})}',
              flush=True)
    auth = 'enabled' if os.environ.get('DASHBOARD_AUTH') else 'disabled'
    print(f'Container user: UID={os.getuid()} GID={os.getgid()} · Dashboard auth: {auth}', flush=True)

    enabled = os.environ.get('SUBSYNC_WHISPER_GPU') == '1'
    devices = sorted(path for path in Path('/dev/dri').glob('renderD*') if path.is_char_device())
    if not enabled and not devices:
        return
    access = ', '.join(f'{path} ({"accessible" if os.access(path, os.R_OK | os.W_OK) else "permission denied"})'
                       for path in devices) or 'none mounted'
    print(f'Whisper Vulkan: {"enabled" if enabled else "disabled"} · Render nodes: {access}', flush=True)

    from ctypes import CDLL, byref, c_int, c_size_t, c_void_p, create_string_buffer

    vulkan = CDLL('libggml-vulkan.so.0')
    vulkan.ggml_backend_vk_reg.restype = c_void_p
    vulkan.ggml_backend_vk_get_device_count.restype = c_int
    if not vulkan.ggml_backend_vk_reg():
        print('Whisper Vulkan: backend initialization failed')
        return
    count = vulkan.ggml_backend_vk_get_device_count()
    if not count:
        print('Whisper Vulkan: no compatible device found; Whisper will use CPU')
        return
    for index in range(count):
        name = create_string_buffer(256)
        free, total = c_size_t(), c_size_t()
        vulkan.ggml_backend_vk_get_device_description(index, name, c_size_t(len(name)))
        vulkan.ggml_backend_vk_get_device_memory(index, byref(free), byref(total))
        print(f'Whisper Vulkan{index}: {name.value.decode(errors="replace")} '
              f'({free.value // (1024 ** 2)} MiB free / {total.value // (1024 ** 2)} MiB total)')


def translate_srt(source, destination, target, provider):
    import pysubs2
    from subsync.synchro.translate import deeplCode

    subtitles = pysubs2.load(source, encoding='utf-8')
    cues = [cue for cue in subtitles if not cue.is_comment and cue.plaintext.strip()]
    texts = list(dict.fromkeys(cue.plaintext.strip() for cue in cues))
    if not texts:
        raise ValueError('No subtitle text to translate')
    if provider == 'deepl':
        import deepl

        client = getattr(deepl, 'DeepLClient', deepl.Translator)(os.environ['DEEPL_AUTH_KEY'].strip())
        translations = [
            result.text
            for offset in range(0, len(texts), 40)
            for result in client.translate_text(texts[offset:offset + 40],
                                                target_lang=deeplCode(target, is_target=True))
        ]
    else:
        from deep_translator import GoogleTranslator

        translations = GoogleTranslator(source='auto', target=target).translate_batch(texts)
    if len(texts) != len(translations) or any(not text or not text.strip() for text in translations):
        raise ValueError('Incomplete translation response')
    mapping = dict(zip(texts, translations))
    for cue in cues:
        cue.plaintext = mapping[cue.plaintext.strip()]
    subtitles.save(destination, encoding='utf-8', format_='srt')


def main():
    args = sys.argv[1:]
    if args[0] == '--translate-srt':
        try:
            translate_srt(*args[1:])
        except Exception as error:
            print(f'Subtitle translation failed ({type(error).__name__})', file=sys.stderr)
            return 1
        return 0
    if args[0] == '--startup-report':
        report_startup()
        return 0
    notify_ready = args[0] == '--notify-ready'
    startup = args[0] == '--prepare-models'
    if notify_ready or startup:
        args = args[1:]
    lock_path = Path(args[0])
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    if startup:
        try:
            return prepare_startup_models(lock_path)
        except Exception as error:
            print(f'SubSync model preparation: {error}', file=sys.stderr)
            return 1
    with lock_path.open('a') as cache_lock:
        # Import and initialize upstream only after gaining read access: its
        # asset manager reads the on-disk catalog and model descriptors lazily.
        fcntl.flock(cache_lock, fcntl.LOCK_SH)
        from subsync import cli
        from subsync.assets import assetManager
        from subsync.assets.item import Asset
        from subsync.assets.mgr import AssetManager
        from subsync.settings import settings
        from subsync.__main__ import subsync

        download_assets = cli.AssetsDownloader.run
        remove_local_data = Asset._removeLocalData
        exclusive = False
        cleanup_lock = threading.RLock()
        cache_generation = 0

        def identity(path):
            try:
                stat = os.stat(path)
                return (stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size)
            except OSError:
                return None

        def remove_with_write_lock(asset):
            nonlocal cache_generation
            # Upstream's apparent reads can remove malformed descriptors or
            # dictionaries. Preserve that repair behavior, but exclude readers.
            with cleanup_lock:
                if exclusive:
                    return remove_local_data(asset)
                before = identity(asset.path)
                fcntl.flock(cache_lock, fcntl.LOCK_EX)
                try:
                    if identity(asset.path) != before:
                        # Lock conversion releases shared access. An installer
                        # may have repaired this asset while we waited.
                        try:
                            asset._local = asset._readLocalData() or {}
                            return
                        except Exception:
                            pass
                    return remove_local_data(asset)
                finally:
                    fcntl.flock(cache_lock, fcntl.LOCK_SH)
                    cache_generation += 1

        Asset._removeLocalData = remove_with_write_lock

        def ensure_assets(self, tasks):
            nonlocal exclusive, cache_generation
            engine = settings().get('speechEngine')
            languages = {task.ref.lang for task in tasks if task.ref and task.ref.type == 'audio'}
            if not list(pending_models(engine, languages)) and not assetManager().getAssetsForTasks(tasks).notInstalled():
                return True

            # Queue installers without holding a read lock. Once the first
            # installer finishes, others can recheck under shared access and
            # join its alignment immediately instead of waiting for it to end.
            fcntl.flock(cache_lock, fcntl.LOCK_UN)
            with Path(str(lock_path) + '.install').open('a') as install_lock:
                fcntl.flock(install_lock, fcntl.LOCK_EX)
                fcntl.flock(cache_lock, fcntl.LOCK_SH)
                AssetManager._instance = None
                models = list(pending_models(engine, languages))
                if not models and not assetManager().getAssetsForTasks(tasks).notInstalled():
                    return True

                # Only this installer can request write access. Active readers
                # retain their models until alignment ends.
                fcntl.flock(cache_lock, fcntl.LOCK_EX)
                exclusive = True
                try:
                    for model in models:
                        install_model(*model)
                    if (assetManager().getAssetsForTasks(tasks).notInstalled()
                            and not download_assets(self, tasks)):
                        return False
                    # Upstream's successful return alone does not prove that
                    # every required descriptor was installed and is readable.
                    AssetManager._instance = None
                    if assetManager().getAssetsForTasks(tasks).notInstalled():
                        print('SubSync download did not install all required assets', file=sys.stderr)
                        return False
                    return True
                finally:
                    exclusive = False
                    fcntl.flock(cache_lock, fcntl.LOCK_SH)
                    cache_generation += 1

        def prepare_and_notify(self, tasks):
            while True:
                generation = cache_generation
                if not ensure_assets(self, tasks):
                    return False
                if generation == cache_generation:
                    break
                # Cleanup may have released shared access while another writer
                # updated a different required asset. Refresh every descriptor,
                # and require one successful pass without lock conversion.
                AssetManager._instance = None
            if notify_ready:
                os.write(3, b'ready\n')
            return True

        cli.AssetsDownloader.run = prepare_and_notify
        # Retain shared access until alignment ends; writers cannot replace a
        # model or dictionary that another process is currently using.
        return subsync(args[1:])


if __name__ == '__main__':
    sys.exit(main())
