import { standaloneHistory, translationPath, TranslationRecord } from './translationHistory';
import { computeSrtFingerprint } from './fingerprint';
import { runSetting } from './runSettings';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { publishSubtitle } from './subtitleOutput';
import { mkdtemp, rm } from 'fs/promises';
import { homedir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { getSuffixConfig } from './config';
import {
  buildOutputPath,
  ENGINE_OUTPUT_LIMIT,
  execPromise,
  getTimeoutMs,
  isNonEmptyFile,
  ProcessingResult,
} from './helpers';
import { withUtf8Subtitle } from './subtitleEncoding';
import { getSubsyncLanguage } from './subsyncLanguages';

const execFileAsync = promisify(execFile);
const pendingStarts = new Map<string, Promise<void>>();

async function reserveStartup(lockPath: string, deadline: number): Promise<() => void> {
  const key = resolve(lockPath);
  const previous = pendingStarts.get(key) || Promise.resolve();
  let unlock!: () => void;
  const released = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  // Even a caller that times out must leave later callers behind the current
  // preparation, rather than allowing them to start during its download.
  const tail = previous.then(() => released);
  pendingStarts.set(key, tail);
  void tail.then(() => {
    if (pendingStarts.get(key) === tail) pendingStarts.delete(key);
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Timed out waiting for SubSync model preparation');
    await Promise.race([
      previous,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for SubSync model preparation')), remaining);
      }),
    ]);
    return unlock;
  } catch (error) {
    unlock();
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function detectReferenceLanguage(
  videoPath: string,
  refStream: string | undefined,
  timeoutMs: number,
): Promise<string> {
  // The bundled PATH wrapper forks a child; probing the binary directly keeps
  // timeout termination attached to the actual process doing media I/O.
  const executable = process.env.SUBSYNC_FFPROBE_PATH || '/usr/bin/ffprobe';
  const { stdout } = await execFileAsync(
    executable,
    ['-v', 'error', '-show_entries', 'stream=index,codec_type:stream_tags=language', '-of', 'json', videoPath],
    { timeout: Math.min(timeoutMs, 30000) },
  ).catch((error: Error & { code?: string | number; killed?: boolean; signal?: string; stderr?: string }) => {
    const reason = error.killed && error.signal === 'SIGTERM' ? 'timed out' : `failed (${error.code ?? error.signal})`;
    const detail = error.stderr?.trim().slice(-ENGINE_OUTPUT_LIMIT);
    throw new Error(`ffprobe ${reason}: ${videoPath}${detail ? `\n${detail}` : ''}`);
  });
  const probe = JSON.parse(stdout) as {
    streams?: { index: number; codec_type?: string; tags?: { language?: string } }[];
  };
  const stream = refStream
    ? probe.streams?.find((entry) => entry.index === Number(refStream) - 1)
    : probe.streams?.find((entry) => entry.codec_type === 'audio');
  if (!stream || stream.codec_type !== 'audio') {
    throw new Error('Selected reference stream is not audio or no audio stream was found');
  }
  const language = stream.tags?.language && getSubsyncLanguage(stream.tags.language);
  if (!language) {
    throw new Error('Cannot determine a supported audio language from metadata; set SUBSYNC_REF_LANG');
  }
  return language;
}

export async function generateSubsyncSubtitles(
  srtPath: string,
  videoPath: string,
  onLog?: (chunk: string) => void,
  history = standaloneHistory,
  replacement?: TranslationRecord['pending'],
): Promise<ProcessingResult> {
  const outputPath = buildOutputPath(srtPath, getSuffixConfig().subsync);
  if (resolve(outputPath) === resolve(srtPath))
    return { success: false, message: 'Output path must differ from the source subtitle' };
  const target = runSetting('translateTo');
  const provider = String(runSetting('translateProvider') ?? 'google');
  const python = process.env.SUBSYNC_PYTHON || '/opt/subsync/bin/python';
  const bridge = join(__dirname, 'subsyncBridge.py');
  const deadline = Date.now() + getTimeoutMs();
  const remainingTimeout = () => Math.max(1, deadline - Date.now());
  let tempDir: string | undefined;
  let releaseStartup: (() => void) | undefined;
  const translate = async (freshSync = false) => {
    if (!target) return undefined;
    const translatedPath = translationPath(srtPath, getSuffixConfig().subsync, String(target));
    const existing = { success: true, skipped: true, message: `Translation already exists: ${translatedPath}` };
    try {
      let previous = history.getTranslation(translatedPath);
      const synced = await computeSrtFingerprint(outputPath);
      const translated = isNonEmptyFile(translatedPath) ? await computeSrtFingerprint(translatedPath) : null;
      const force = !!runSetting('force');
      if (
        !freshSync &&
        previous?.pending &&
        (previous.synced !== synced ||
          (replacement &&
            (previous.pending.source !== replacement.source || previous.pending.video !== replacement.video)))
      ) {
        throw new Error('Source, video or pending sync output changed. Review before forcing another run.');
      }
      if (previous?.pending && replacement === null) {
        previous = { ...previous, pending: null };
        history.saveTranslation(translatedPath, previous);
      }
      if (!force && translated) {
        if (!previous || (!previous.retry && previous.synced === synced)) return existing;
        if (previous.translated !== translated)
          throw new Error('Translation changed outside this run. Review before forcing a retry.');
      }
      const pending = freshSync ? (replacement ?? null) : (previous?.pending ?? null);
      history.saveTranslation(translatedPath, { synced, translated, retry: true, pending });
      tempDir ??= await mkdtemp(join(dirname(outputPath), '.subsync-'));
      const staged = join(tempDir, 'translated.srt');
      await execPromise(python, remainingTimeout(), undefined, [
        bridge,
        '--translate-srt',
        outputPath,
        staged,
        String(target),
        provider,
      ]);
      if (!isNonEmptyFile(staged)) throw new Error('Translator returned no subtitle');
      const fingerprint = await computeSrtFingerprint(staged);
      if (synced !== (await computeSrtFingerprint(outputPath)))
        throw new Error('Synchronized subtitle changed during translation');
      if (translated && !force && translated !== (await computeSrtFingerprint(translatedPath)))
        throw new Error('Translation changed during retry');
      if (!publishSubtitle(staged, translatedPath, force || !!translated))
        throw new Error('Translation destination changed during processing');
      history.saveTranslation(translatedPath, { synced, translated: fingerprint, retry: false, pending });
      const message = `Translated subtitle saved: ${translatedPath}`;
      onLog?.(message);
      return { success: true, message };
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr?.trim() || String(error);
      const message = `Translation to ${target} via ${provider} failed${detail ? `: ${detail}` : ''}`;
      onLog?.(message);
      return { success: false, message };
    }
  };
  try {
    if (!runSetting('force') && isNonEmptyFile(outputPath)) {
      const translation = await translate();
      return { success: true, message: `Skipping ${outputPath} - already processed`, translation, skipped: true };
    }
    // Read the original name: encoding normalization can replace it with input.srt.
    const languageTag = basename(srtPath).match(/\.([a-z]{2,3})(?:\.(?:forced|sdh|cc|hi))*\.srt$/i)?.[1];
    const configuredSubLang = String(runSetting('subtitleLanguage') ?? process.env.SUBSYNC_SUB_LANG ?? '');
    const configuredRefLang = String(runSetting('refLanguage') ?? process.env.SUBSYNC_REF_LANG ?? '');
    const subLang = configuredSubLang
      ? getSubsyncLanguage(configuredSubLang)
      : languageTag
        ? getSubsyncLanguage(languageTag)
        : undefined;
    let refLang = configuredRefLang ? getSubsyncLanguage(configuredRefLang) : undefined;
    if (configuredSubLang && !subLang) {
      throw new Error(`SUBSYNC_SUB_LANG is unsupported by SubSync: ${process.env.SUBSYNC_SUB_LANG}`);
    }
    if (configuredRefLang && !refLang) {
      throw new Error(`SUBSYNC_REF_LANG is unsupported by SubSync: ${process.env.SUBSYNC_REF_LANG}`);
    }
    const speechEngine = String(runSetting('speechEngine') ?? (process.env.SUBSYNC_SPEECH_ENGINE || 'sphinx'));
    if (!['sphinx', 'vosk', 'whisper'].includes(speechEngine)) {
      throw new Error('SUBSYNC_SPEECH_ENGINE must be sphinx, vosk, or whisper');
    }
    const jobs = String(runSetting('subJobs') ?? (process.env.SUBSYNC_JOBS || '1'));
    if (!/^[1-9]\d*$/.test(jobs) || !Number.isSafeInteger(Number(jobs))) {
      throw new Error('SUBSYNC_JOBS must be a positive integer');
    }
    const gpuWhisper = speechEngine === 'whisper' && process.env.SUBSYNC_WHISPER_GPU === '1';
    if (gpuWhisper && jobs !== '1') {
      onLog?.(`Whisper Vulkan limits decoder workers to 1 per file (requested ${jobs}).\n`);
    }
    const refStream = String(runSetting('refStream') ?? process.env.SUBSYNC_REF_STREAM ?? '');
    if (refStream && !/^[1-9]\d*$/.test(refStream)) {
      throw new Error('SUBSYNC_REF_STREAM must be a positive, 1-based stream number');
    }
    const lockPath = process.env.SUBSYNC_LOCK_PATH || join(homedir(), '.config', 'subsync', '.subsyncarr.lock');
    releaseStartup = await reserveStartup(lockPath, deadline);
    if (!refLang) refLang = await detectReferenceLanguage(videoPath, refStream, remainingTimeout());

    tempDir = await mkdtemp(join(dirname(outputPath), '.subsync-'));
    const tempOutput = join(tempDir, 'output.subsync.srt');

    return await withUtf8Subtitle(srtPath, onLog, async (inputPath) => {
      const args = [
        '--cli',
        '--engine',
        speechEngine,
        '--jobs',
        gpuWhisper ? '1' : jobs,
        'sync',
        '--sub',
        inputPath,
        '--sub-enc',
        'UTF-8',
        '--ref',
        videoPath,
        ...(refStream ? ['--ref-stream', refStream] : ['--ref-stream-by-type', 'audio']),
        '--out',
        tempOutput.replace(/\{/g, '{{').replace(/\}/g, '}}'),
        '--out-enc',
        'UTF-8',
      ];
      if (subLang) args.push('--sub-lang', subLang);
      if (refLang) args.push('--ref-lang', refLang);

      // The bridge allows concurrent readers and locks missing-asset downloads
      // exclusively. File concurrency remains controlled by the worker pool.
      console.log(`${new Date().toLocaleString()} Processing: subsync ${JSON.stringify(args)}`);
      const { stdout, stderr } = await execPromise(
        python,
        remainingTimeout(),
        onLog,
        [bridge, '--notify-ready', lockPath, ...args],
        releaseStartup,
      );
      if (!isNonEmptyFile(tempOutput)) {
        throw Object.assign(new Error('SubSync did not produce a non-empty subtitle file'), { stdout, stderr });
      }
      if (!publishSubtitle(tempOutput, outputPath)) {
        return {
          success: true,
          skipped: true,
          message: `Skipping ${outputPath} - already processed`,
          translation: await translate(),
        };
      }
      return {
        success: true,
        message: `Successfully processed: ${outputPath}`,
        translation: await translate(true),
        stdout: stdout || undefined,
        stderr: stderr || undefined,
      };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const execError = error as { stdout?: string; stderr?: string };
    const isTimeout = /SIGTERM|timed out/i.test(message);
    return {
      success: false,
      message: isTimeout
        ? `Timeout: ${outputPath} took longer than allowed timeout`
        : `Error processing ${outputPath}: ${message}`,
      stdout: execError.stdout || undefined,
      stderr: execError.stderr || undefined,
    };
  } finally {
    // Spawn errors, failed preparation and timeouts also unblock the queue.
    releaseStartup?.();
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(console.error);
  }
}
