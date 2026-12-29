"""Run SubSync concurrently while protecting its shared model cache."""
import errno
import fcntl
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp
from zipfile import ZipFile


WHISPER = json.loads(Path(__file__).with_name('whisperModels.json').read_text(encoding='utf8'))
VOSK = json.loads(Path(__file__).with_name('voskModels.json').read_text(encoding='utf8'))


def whisper_spec(lang):
    from subsync import config

    speech_dir = Path(config.assetdir) / 'speech'
    selected = os.environ.get('SUBSYNC_WHISPER_MODEL')
    if not selected and lang:
        descriptor = speech_dir / f'{lang}.whisper.speech'
        # Earlier releases generated this exact Tiny descriptor for every language.
        if descriptor.is_file() and json.loads(descriptor.read_text(encoding='utf8')) != {
                'whisper': {'model': './ggml-tiny-q5_1.bin'}}:
            return None
    name = selected or WHISPER['default']
    if name not in WHISPER['models']:
        raise ValueError(f'Unsupported SUBSYNC_WHISPER_MODEL: {name}')
    target = speech_dir / 'whisper' / f'ggml-{name}.bin'
    url = f"https://huggingface.co/ggerganov/whisper.cpp/resolve/{WHISPER['revision']}/{target.name}"
    return target, url, WHISPER['models'][name]['sha256']


def load_whisper(lang, load_custom):
    from subsync.data import languages

    spec = whisper_spec(lang)
    if not spec:
        return load_custom(lang)
    target = spec[0]
    info = languages.get(code3=lang)
    print(f'Whisper model: {target.name}', file=sys.stderr, flush=True)
    return {'engine': 'whisper', 'sampleformat': 'FLT', 'samplerate': '16000',
            'whisper': {'model': str(target), 'language': info.code2 if info and info.code2 else 'auto'}}


def prepare_whisper(lock_path, languages):
    from subsync import config

    # Immutable model files are published by rename. Only installers need this
    # lock, so another worker can keep reading its model throughout a download.
    with Path(str(lock_path) + '.whisper').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        directory = Path(config.assetdir) / 'speech' / 'whisper'
        # SIGTERM and SIGKILL bypass TemporaryDirectory cleanup. Only reclaim
        # our known scratch files, never a descriptor or an unrelated directory.
        for scratch in directory.glob('.model-????????'):
            if scratch.is_symlink() or not scratch.is_dir():
                continue
            for name in ('download', 'verified'):
                (scratch / name).unlink(missing_ok=True)
            if not any(scratch.iterdir()):
                scratch.rmdir()

        for lang in languages:
            spec = whisper_spec(lang)
            if spec:
                target, url, checksum = spec
                install_whisper(target, url, checksum)
                return target.stem.removeprefix('ggml-')
        if languages:
            lang = next(iter(languages))
            descriptor = directory.parent / f'{lang}.whisper.speech'
            metadata = json.loads(descriptor.read_text(encoding='utf8'))
            model = metadata.get('whisper', {}).get('model') or metadata.get('dir') or descriptor.name
            return 'custom/' + Path(model).name


def download_model(url, archive, checksum):
    import requests

    print(f'Downloading SubSync model {url.rsplit("/", 1)[-1]}', file=sys.stderr, flush=True)
    digest = hashlib.sha256()
    with requests.get(url, stream=True, timeout=(10, 30)) as response:
        response.raise_for_status()
        with archive.open('wb') as output:
            for chunk in response.iter_content(1024 * 1024):
                output.write(chunk)
                digest.update(chunk)
    if digest.hexdigest() != checksum:
        raise RuntimeError(f'Checksum mismatch for {url}')


def file_digest(path):
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def install_whisper(target, url, checksum):
    if target.is_file() and file_digest(target) == checksum:
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='.model-', dir=target.parent) as scratch:
        archive = Path(scratch) / 'download'
        download_model(url, archive, checksum)
        archive.rename(target)


def vosk_signature(target):
    files = {}
    for path in sorted(target.rglob('*')):
        if path.is_symlink():
            return None  # Linked directories can change outside this tree.
        stat = path.stat()
        files[str(path)] = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    return vosk_manifest_digest(files)


def check_vosk_layout(directory):
    def present(path):
        return path.is_file() and path.stat().st_size > 0

    # Vosk supports both the original flat layout and split am/conf/graph trees.
    for acoustic, config, graph in [
        ('am/final.mdl', 'conf', 'graph'), ('final.mdl', '', ''),
    ]:
        if not present(directory / acoustic):
            continue
        if config and not present(directory / config / 'model.conf'):
            continue
        if not any(present(directory / config / f) for f in ('mfcc.conf', 'fbank.conf')):
            continue
        if present(directory / graph / 'HCLG.fst') or all(
                present(directory / graph / f) for f in ('HCLr.fst', 'Gr.fst', 'disambig_tid.int')):
            return
    raise ValueError(f'Incomplete custom Vosk model at {directory}')


def vosk_spec(lang, speech_dir=None):
    if speech_dir is None:
        from subsync import config
        speech_dir = Path(config.assetdir) / 'speech'
    selected = os.environ.get('SUBSYNC_VOSK_MODEL') or 'auto'
    if selected == 'auto':
        descriptor = speech_dir / f'{lang}.vosk.speech'
        if descriptor.is_file():
            metadata = json.loads(descriptor.read_text(encoding='utf8'))
            # Preserve custom descriptors but upgrade the old generated English default.
            if lang != 'eng' or metadata != {'vosk': {'model': './vosk-model-small-en-us-0.15'}}:
                if not isinstance(metadata, dict) or not isinstance(metadata.get('vosk', {}), dict):
                    raise ValueError(f'Invalid Vosk descriptor: {descriptor}')
                model = metadata.get('vosk', {}).get('model') or metadata.get('dir')
                if not isinstance(model, str) or not model.strip():
                    raise ValueError(f'Missing Vosk model path: {descriptor}')
                target = (speech_dir / model).resolve()
                check_vosk_layout(target)
                return 'custom/' + target.name, target
        selected = VOSK['defaults'].get(lang)
        if not selected:
            raise ValueError(f'No automatic Vosk model for {lang}. Supply speech/{lang}.vosk.speech')
    model = VOSK['models'].get(selected)
    if not model:
        raise ValueError(f'Unsupported SUBSYNC_VOSK_MODEL: {selected}')
    if model['language'] != lang:
        raise ValueError(f'Vosk model {selected} does not match {lang} audio. Choose automatic selection.')
    return selected, speech_dir / 'vosk' / f'vosk-model-{selected}'


def vosk_manifest(directory, checksum):
    files = {str(path.relative_to(directory)): file_digest(path)
             for path in directory.rglob('*') if path.is_file() and path.name != '.verified.json'}
    return {'archive': checksum, 'files': files}


def vosk_file(target, path):
    dest = target / path
    if Path(path).is_absolute() or '..' in Path(path).parts or dest.resolve() != target.resolve() / path:
        raise ValueError(f'Unexpected path in Vosk model: {path}')
    return dest


def vosk_manifest_digest(files):
    return hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()


def pending_vosk_marker(recovery, stat):
    return recovery / f'.pending-{stat.st_dev}-{stat.st_ino}'


def vosk_read_lease(source, main_thread):
    try:
        if main_thread:
            fcntl.fcntl(source, fcntl.F_SETLEASE, fcntl.F_RDLCK)
        else:
            # Workers cannot set SIGIO handlers. Acquire the lease in a helper
            # sharing the same open file description, then verify it outlived the helper.
            result = subprocess.run([
                sys.executable, '-I', '-S', '-c',
                'import fcntl, signal\nsignal.signal(signal.SIGIO, signal.SIG_IGN)\n'
                'try: fcntl.fcntl(0, fcntl.F_SETLEASE, fcntl.F_RDLCK)\n'
                'except OSError as error: raise SystemExit(error.errno)'
            ], stdin=source, stderr=subprocess.DEVNULL)
            if result.returncode:
                raise OSError(result.returncode, 'Could not acquire Vosk read lease')
        return fcntl.fcntl(source, fcntl.F_GETLEASE) == fcntl.F_RDLCK
    except AttributeError:
        return None
    except OSError as error:
        if error.errno in (errno.EOPNOTSUPP, errno.ENOSYS, errno.EINVAL):
            return None  # Permanently unsupported. Retain the file without retrying.
        return False


def discard_vosk_file(item, recovery, matches, expected_id=None):
    """Return False when cleanup should retry a matching file later."""
    # Claim the file before checking it. A replacement at the original path
    # must never be unlinked, including when restoring a conflicting edit.
    holding = Path(mkdtemp(prefix='.checking-', dir=recovery))
    claimed = holding / item.name
    try:
        # Pin the inode across rename so a replacement cannot reuse its number.
        fd = os.open(item, os.O_PATH | os.O_NOFOLLOW)
        try:
            original = os.fstat(fd)
            if expected_id is not None and expected_id != [original.st_ino, original.st_ctime_ns]:
                return True
            item.rename(claimed)
            before = claimed.lstat()
            if not os.path.samestat(original, before):
                return True
        finally:
            os.close(fd)
        if claimed.is_symlink() or not claimed.is_file() or not matches(claimed):
            return True
        main_thread = threading.current_thread() is threading.main_thread()
        if main_thread:
            previous = signal.signal(signal.SIGIO, signal.SIG_IGN)
        try:
            with claimed.open('rb') as source:
                lease = vosk_read_lease(source, main_thread)
                if lease is None:
                    return True
                if not lease or claimed.lstat().st_ctime_ns != before.st_ctime_ns:
                    return False
                claimed.unlink()
                return True
        finally:
            if main_thread:
                signal.signal(signal.SIGIO, previous)
    finally:
        if os.path.lexists(claimed):
            subprocess.run(['mv', '--no-clobber', '--no-copy', '-T', str(claimed), str(item)], check=True)
        if not any(holding.iterdir()):
            holding.rmdir()
        else:
            print(f'Preserved conflicting Vosk file at {claimed}', file=sys.stderr)


def recovery_identity(stat):
    # chown and the claim/restore rename change ctime even when content is unchanged.
    # Keep ctime for in-flight checks only. Cleanup also verifies the pinned digest.
    return [stat.st_ino, stat.st_size, stat.st_mtime_ns]


def vosk_identity(path):
    return recovery_identity(path.lstat())


def matches_recovery_id(saved, stat):
    # Accept earlier two-field records only when their original ctime still matches.
    return saved in (recovery_identity(stat), [stat.st_ino, stat.st_ctime_ns])


def save_vosk_retry(pending, remaining):
    with TemporaryDirectory(dir=pending.parent) as temp:
        state = Path(temp) / 'pending'
        state.write_text(json.dumps(remaining), encoding='utf8')
        state.replace(pending)


def clean_vosk_stage(old, pending):
    # A pending directory can acquire local files after an interrupted exchange.
    marker = old / '.verified.json'
    if marker.is_symlink() or not marker.is_file():
        return True
    try:
        raw = marker.read_bytes()
        manifest = json.loads(raw)
        # A legacy empty marker identifies the directory, never its individual files.
        remaining = json.loads(pending.read_bytes())
        if not isinstance(remaining, dict) or not remaining:
            return True
    except (ValueError, RecursionError):
        return True
    files = manifest.get('files') if isinstance(manifest, dict) else None
    if not isinstance(files, dict) or not all(isinstance(value, str) for value in files.values()):
        return True
    digest = vosk_manifest_digest(files)
    if not any(model['sha256'] == manifest.get('archive') and model['manifestSha256'] == digest
               for model in VOSK['models'].values()):
        return True

    retry = {}
    marker_stat = marker.lstat()
    marker_id = recovery_identity(marker_stat)
    for path, expected in files.items():
        if path not in remaining:
            continue
        try:
            item = vosk_file(old, path)
        except (ValueError, RuntimeError):
            continue  # Keep local symlinks and their targets.
        if not item.is_file():
            continue
        before = item.lstat()
        if not matches_recovery_id(remaining[path], before):
            continue
        if not discard_vosk_file(item, old.parent, lambda candidate: file_digest(candidate) == expected,
                                 [before.st_ino, before.st_ctime_ns]):
            after = item.lstat()
            if os.path.samestat(before, after):
                retry[path] = recovery_identity(before)
        parent = item.parent
        while parent != old and not any(parent.iterdir()):
            parent.rmdir()
            parent = parent.parent

    # Keep both markers until every busy file can be checked again.
    original_marker = matches_recovery_id(remaining.get(marker.name), marker_stat)
    if retry:
        if original_marker:
            retry[marker.name] = marker_id
        save_vosk_retry(pending, retry)
        return False
    if not original_marker:
        return True
    if raw == json.dumps({'archive': manifest['archive'], 'files': files}).encode():
        if not discard_vosk_file(marker, old.parent, lambda candidate: candidate.read_bytes() == raw,
                                 [marker_stat.st_ino, marker_stat.st_ctime_ns]):
            save_vosk_retry(pending, {marker.name: marker_id})
            return False
    if not any(old.iterdir()):
        old.rmdir()
    return True


def clean_vosk_installs(directory):
    # Only the unpublished staging directory matches the recorded identity.
    for recovery in directory.glob('.recovered-????????'):
        try:
            old = recovery / 'old'
            if recovery.is_symlink() or old.is_symlink() or not old.is_dir():
                continue
            pending = pending_vosk_marker(recovery, old.stat())
            if pending.is_file() and not pending.is_symlink() and clean_vosk_stage(old, pending):
                pending.unlink()
                if not any(recovery.iterdir()):
                    recovery.rmdir()
        except (OSError, subprocess.CalledProcessError) as error:
            print(f'Could not clean Vosk recovery {recovery}: {error}', file=sys.stderr)

    for scratch in directory.glob('.install-????????'):
        try:
            if scratch.is_symlink() or not (scratch / '.vosk-install').is_file():
                continue
            # Older versions moved the entire live model here before publishing.
            # The scratch name does not identify which model was interrupted.
            if (scratch / 'old').exists() or (scratch / 'old').is_symlink():
                recovered = directory / scratch.name.replace('.install-', '.recovered-')
                scratch.rename(recovered)
                print(f'Preserved interrupted Vosk installation at {recovered}', file=sys.stderr)
            else:
                shutil.rmtree(scratch)
        except OSError as error:
            print(f'Could not clean Vosk installation {scratch}: {error}', file=sys.stderr)


def publish_vosk(staged, target, files, managed, lock):
    if not target.exists():
        staged.rename(target)
        return
    def version(path):
        stat = path.lstat()
        return stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns

    previous = {}
    for path in [*files, '.verified.json']:
        dest = vosk_file(target, path)
        if not dest.exists():
            continue
        previous[path] = version(dest)
        if not dest.is_file() or (path in files and path not in managed and file_digest(dest) != files[path]):
            raise ValueError(f'Refusing to overwrite an unmanaged Vosk model file at {dest}')

    # Keep the exchanged directory outside temporary cleanup, even on SIGKILL.
    recovery = Path(mkdtemp(prefix='.recovered-', dir=target.parent))
    old = recovery / 'old'
    original = staged.stat()
    pending = pending_vosk_marker(recovery, original)
    save_vosk_retry(pending, {path: vosk_identity(staged / path) for path in [*files, '.verified.json']})
    staged.rename(old)
    try:
        subprocess.run(['mv', '--exchange', '--no-copy', '-T', str(old), str(target)],
                       check=True, pass_fds=(lock.fileno(),))
    except (OSError, subprocess.CalledProcessError):
        if os.path.samestat(original, old.stat()):
            old.rename(staged)
            pending.unlink()
            recovery.rmdir()
        raise

    # Move additions from the actual previous directory, including late writes.
    # A conflict at the new location keeps both versions for manual recovery.
    def reconcile(directory):
        for item in directory.iterdir():
            try:
                relative = item.relative_to(old)
                dest = target / relative
                if str(relative) in files or str(relative) == '.verified.json':
                    saved = previous.get(str(relative))
                    if saved == version(item):
                        # Rename changes ctime. Hash before claiming, then verify the
                        # original version again in case a writer changed it during hashing.
                        digest = file_digest(item)
                        if saved == version(item):
                            discard_vosk_file(item, recovery, lambda path: file_digest(path) == digest,
                                              [saved[0], saved[3]])
                elif not dest.exists() and not dest.is_symlink():
                    subprocess.run(['mv', '--no-clobber', '--no-copy', '-T', str(item), str(dest)], check=True)
                elif (item.is_dir() and not item.is_symlink()
                      and dest.is_dir() and not dest.is_symlink()):
                    reconcile(item)
            except (OSError, subprocess.CalledProcessError) as error:
                print(f'Could not reconcile previous Vosk file {item}: {error}', file=sys.stderr)
        if not any(directory.iterdir()):
            directory.rmdir()

    try:
        reconcile(old)
        pending.unlink()
        if not any(recovery.iterdir()):
            recovery.rmdir()
    except OSError as error:
        print(f'Could not clean previous Vosk model {recovery}: {error}', file=sys.stderr)
    finally:
        if recovery.exists():
            print(f'Preserved previous Vosk files at {recovery}', file=sys.stderr)


def prepare_vosk(lock_path, lang):
    name, target = vosk_spec(lang)
    if name.startswith('custom/'):
        return name
    model = VOSK['models'][name]
    checksum = model['sha256']
    with Path(str(lock_path) + '.vosk').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        target.parent.mkdir(parents=True, exist_ok=True)
        clean_vosk_installs(target.parent)
        marker = target / '.verified.json'
        layouts = ('am/final.mdl', 'final.mdl')
        if target.is_symlink() or marker.is_symlink():
            raise ValueError(f'Refusing to overwrite an unmanaged Vosk model at {target}')
        try:
            saved = json.loads(marker.read_text(encoding='utf8'))
        except (FileNotFoundError, ValueError, RecursionError):
            saved = None
        managed = saved.get('files') if isinstance(saved, dict) and saved.get('archive') == checksum else None
        if (not isinstance(managed, dict) or not all(isinstance(value, str) for value in managed.values())
                or vosk_manifest_digest(managed) != model['manifestSha256']):
            managed = {}
        if target.exists() and not managed and not any((target / path).is_file() for path in layouts):
            raise ValueError(f'Refusing to overwrite an unmanaged Vosk model at {target}')
        if managed and all(
                vosk_file(target, path).is_file() and file_digest(target / path) == digest
                for path, digest in managed.items()):
            return name
        with TemporaryDirectory(prefix='.install-', dir=target.parent) as scratch:
            scratch = Path(scratch)
            (scratch / '.vosk-install').touch()
            archive = scratch / 'download'
            download_model(f'https://alphacephei.com/vosk/models/{target.name}.zip', archive, checksum)
            with ZipFile(archive) as package:
                package.extractall(scratch / 'unpacked')
            roots = [root for root in (scratch / 'unpacked').iterdir()
                     if any((root / path).is_file() and (root / path).stat().st_size for path in layouts)]
            if len(roots) != 1:
                raise ValueError(f'Invalid Vosk model archive: {name}')
            staged = roots[0]
            manifest = vosk_manifest(staged, checksum)
            if vosk_manifest_digest(manifest['files']) != model['manifestSha256']:
                raise ValueError(f'Unexpected Vosk model contents: {name}')
            (staged / marker.name).write_text(json.dumps(manifest), encoding='utf8')
            publish_vosk(staged, target, manifest['files'], managed, lock)
    return name


def load_vosk(lang, load_custom):
    name, target = vosk_spec(lang)
    if name.startswith('custom/'):
        metadata = load_custom(lang)
        metadata.setdefault('vosk', {})['model'] = str(target)
        return metadata
    print(f'Vosk model: {name}', file=sys.stderr, flush=True)
    return {'engine': 'vosk', 'vosk': {'model': str(target)}}


def prepare_startup_models(lock_path):
    engine = os.environ.get('SUBSYNC_SPEECH_ENGINE')
    enabled = {name.strip() for name in os.environ.get('INCLUDE_ENGINES', '').split(',')} - {''}
    if engine not in ('vosk', 'whisper') or (enabled and 'subsync' not in enabled):
        return 0
    configured_lang = os.environ.get('SUBSYNC_REF_LANG', '').strip().lower()
    codes = json.loads(Path(__file__).with_name('subsyncLanguageCodes.json').read_text(encoding='utf8'))
    lang = next((row.split()[0] for row in codes if configured_lang in row.split()), None)
    if configured_lang and not lang:
        raise ValueError(f'Unsupported SUBSYNC_REF_LANG: {configured_lang}')
    if engine == 'whisper':
        prepare_whisper(lock_path, {lang})
        return 0
    if not lang:
        selected = os.environ.get('SUBSYNC_VOSK_MODEL')
        lang = VOSK['models'].get(selected, {}).get('language', 'eng')
    prepare_vosk(lock_path, lang)
    return 0


def vulkan_devices():
    from ctypes import CDLL, c_int, c_void_p

    try:
        vulkan = CDLL('libggml-vulkan.so')
        vulkan.ggml_backend_vk_reg.restype = c_void_p
        vulkan.ggml_backend_vk_get_device_count.restype = c_int
        if vulkan.ggml_backend_vk_reg():
            return vulkan, vulkan.ggml_backend_vk_get_device_count()
    except (OSError, AttributeError):
        pass
    return None, 0


def configure_whisper_workers(args):
    # Explicit GPU requests are already limited by generateSubsyncSubtitles.
    if os.environ.get('SUBSYNC_WHISPER_GPU') or '--engine' not in args or '--jobs' not in args:
        return
    engine = args.index('--engine') + 1
    index = args.index('--jobs') + 1
    if args[engine:engine + 1] != ['whisper'] or index >= len(args) or args[index] == '1':
        return
    if vulkan_devices()[1]:
        print(f'Whisper Vulkan limits decoder workers to 1 per file (requested {args[index]}).', flush=True)
        args[index] = '1'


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
            'SUBSYNC_VOSK_MODEL': 'auto',
            'SUBSYNC_WHISPER_GPU': '1',
            'SUBSYNC_WHISPER_MODEL': WHISPER['default'],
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

    enabled = (os.environ.get('SUBSYNC_WHISPER_GPU') or '1') == '1'
    print("Vosk: CPU (OpenBLAS)", flush=True)
    if not enabled:
        return
    devices = sorted(path for path in Path("/dev/dri").glob("renderD*") if path.is_char_device())
    access = ', '.join(f'{path} ({"accessible" if os.access(path, os.R_OK | os.W_OK) else "permission denied"})'
                       for path in devices) or 'none mounted'
    print(f'Whisper Vulkan: {"automatic" if enabled else "disabled"} · Render nodes: {access}', flush=True)

    from ctypes import byref, c_size_t, create_string_buffer

    vulkan, count = vulkan_devices()
    if not count:
        print('Vulkan: no compatible device found; using CPU')
        return
    for index in range(count):
        name = create_string_buffer(256)
        free, total = c_size_t(), c_size_t()
        vulkan.ggml_backend_vk_get_device_description(index, name, c_size_t(len(name)))
        vulkan.ggml_backend_vk_get_device_memory(index, byref(free), byref(total))
        print(f'Vulkan{index}: {name.value.decode(errors="replace")} '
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
    if args[0] == '--check-vosk-model':
        import ctypes
        lib = ctypes.CDLL('libvosk.so')
        lib.vosk_model_new.restype = ctypes.c_void_p
        lib.vosk_model_free.argtypes = [ctypes.c_void_p]
        model = lib.vosk_model_new(os.fsencode(args[1]))
        if not model:
            return 1
        lib.vosk_model_free(model)
        return 0
    if args[0] == '--vosk-languages':
        speech_dir = Path(args[1])
        os.environ['SUBSYNC_VOSK_MODEL'] = args[2]
        models = {}
        for lang in args[3:]:
            try:
                name, target = vosk_spec(lang, speech_dir)
                models[lang] = [str(target), vosk_signature(target)] if name.startswith('custom/') else None
            except (OSError, ValueError, RuntimeError):
                continue
        print(json.dumps(models))
        return 0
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
    if len(args) > 2 and args[1] in ('--whisper-model', '--vosk-model'):
        key = 'SUBSYNC_WHISPER_MODEL' if args[1] == '--whisper-model' else 'SUBSYNC_VOSK_MODEL'
        os.environ[key] = args[2]
        del args[1:3]
    if startup:
        try:
            return prepare_startup_models(lock_path)
        except Exception as error:
            print(f'SubSync model preparation: {error}', file=sys.stderr)
            return 1
    configure_whisper_workers(args)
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
        from subsync.synchro import speech

        # Each worker selects its own model without rewriting shared language descriptors.
        load_custom = speech.loadWhisperModel
        speech.loadWhisperModel = lambda lang: load_whisper(lang, load_custom)

        load_custom_vosk = speech.loadVoskModel
        speech.loadVoskModel = lambda lang: load_vosk(lang, load_custom_vosk)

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
            if not assetManager().getAssetsForTasks(tasks).notInstalled():
                return True

            # Queue installers without holding a read lock. Once the first
            # installer finishes, others can recheck under shared access and
            # join its alignment immediately instead of waiting for it to end.
            fcntl.flock(cache_lock, fcntl.LOCK_UN)
            with Path(str(lock_path) + '.install').open('a') as install_lock:
                fcntl.flock(install_lock, fcntl.LOCK_EX)
                fcntl.flock(cache_lock, fcntl.LOCK_SH)
                AssetManager._instance = None
                if not assetManager().getAssetsForTasks(tasks).notInstalled():
                    return True

                # Only this installer can request write access. Active readers
                # retain their models until alignment ends.
                fcntl.flock(cache_lock, fcntl.LOCK_EX)
                exclusive = True
                try:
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
            model = None
            engine = settings().get('speechEngine')
            languages = {task.ref.lang for task in tasks if task.ref and task.ref.type == 'audio'}
            if engine == 'whisper':
                model = prepare_whisper(lock_path, languages)
            elif engine == 'vosk':
                for lang in languages:
                    model = prepare_vosk(lock_path, lang)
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
                os.write(3, ('ready ' + (model or '') + '\n').encode())
            return True

        cli.AssetsDownloader.run = prepare_and_notify
        # Retain shared access until alignment ends; writers cannot replace a
        # model or dictionary that another process is currently using.
        return subsync(args[1:])


if __name__ == '__main__':
    sys.exit(main())
