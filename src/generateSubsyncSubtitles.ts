import { Diagnostics, SubtitleInputError } from './subtitleAnalysis';
import { standaloneHistory, translationPath, TranslationRecord } from './translationHistory';
import { computeSrtFingerprint } from './fingerprint';
import { currentSignal, defaultVoskModel, runSetting, speechBackend } from './runSettings';
import { selectAudio, subtitleLanguage } from './audioTrack';
import { adjustTiming, publishSubtitle } from './subtitleOutput';
import { mkdtemp, rm } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { getSuffixConfig } from './config';
import {
  buildOutputPath,
  execPromise,
  getTimeoutMs,
  remainingTimeout,
  isNonEmptyFile,
  ProcessingResult,
} from './helpers';
import { withUtf8Subtitle } from './subtitleEncoding';
import { getSubsyncLanguage } from './subsyncLanguages';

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
  const signal = currentSignal();
  let abort: (() => void) | undefined;
  try {
    signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Timed out waiting for SubSync model preparation');
    await Promise.race([
      previous,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => reject(new Error('Timed out waiting for SubSync model preparation')), remaining);
      }),
    ]);
    return unlock;
  } catch (error) {
    unlock();
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

export async function generateSubsyncSubtitles(
  srtPath: string,
  videoPath: string,
  onLog?: (chunk: string) => void,
  history = standaloneHistory,
  replacement?: TranslationRecord['pending'],
  onModel?: (model: string) => void,
): Promise<ProcessingResult> {
  const outputPath = buildOutputPath(srtPath, getSuffixConfig().subsync);
  if (resolve(outputPath) === resolve(srtPath))
    return { success: false, message: 'Output path must differ from the source subtitle' };
  const target = runSetting('translateTo');
  const provider = String(runSetting('translateProvider') ?? 'google');
  const python = process.env.SUBSYNC_PYTHON || '/opt/subsync/bin/python';
  const bridge = join(__dirname, 'subsyncBridge.py');
  const deadline = Date.now() + getTimeoutMs();
  const diagnostics: Diagnostics = {};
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
      await execPromise(python, remainingTimeout(deadline), undefined, [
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
      if (
        !publishSubtitle(staged, translatedPath, outputPath, deadline, {
          translation: true,
          replace: force || !!translated,
        })
      )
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
    return await withUtf8Subtitle(
      srtPath,
      onLog,
      async (inputPath, repaired) => {
        // Read the original name: encoding normalization can replace it with input.srt.
        const configuredSubLang = String(runSetting('subtitleLanguage') ?? process.env.SUBSYNC_SUB_LANG ?? '');
        const configuredRefLang = String(runSetting('refLanguage') ?? process.env.SUBSYNC_REF_LANG ?? '');
        const subLang = configuredSubLang ? getSubsyncLanguage(configuredSubLang) : subtitleLanguage(srtPath);
        let refLang = configuredRefLang ? getSubsyncLanguage(configuredRefLang) : undefined;
        if (configuredSubLang && !subLang) {
          throw new Error(`SUBSYNC_SUB_LANG is unsupported by SubSync: ${process.env.SUBSYNC_SUB_LANG}`);
        }
        if (configuredRefLang && !refLang) {
          throw new Error(`SUBSYNC_REF_LANG is unsupported by SubSync: ${process.env.SUBSYNC_REF_LANG}`);
        }
        const speechEngine = speechBackend(runSetting('speechEngine'));
        if (speechEngine !== 'sphinx' && speechEngine !== 'vosk' && speechEngine !== 'whisper') {
          throw new Error('SUBSYNC_SPEECH_ENGINE must be sphinx, vosk, or whisper');
        }
        const jobs = String(runSetting('subJobs') ?? (process.env.SUBSYNC_JOBS || '1'));
        if (!/^[1-9]\d*$/.test(jobs) || !Number.isSafeInteger(Number(jobs))) {
          throw new Error('SUBSYNC_JOBS must be a positive integer');
        }
        const model =
          speechEngine === 'whisper'
            ? runSetting('whisperModel')
            : speechEngine === 'vosk'
              ? runSetting('voskModel')
              : undefined;
        const gpuWhisper = speechEngine === 'whisper' && process.env.SUBSYNC_WHISPER_GPU === '1';
        if (gpuWhisper && jobs !== '1') {
          onLog?.(`Whisper Vulkan limits decoder workers to 1 per file (requested ${jobs}).\n`);
        }
        let refStream = String(runSetting('refStream') ?? process.env.SUBSYNC_REF_STREAM ?? '');
        if (refStream && !/^[1-9]\d*$/.test(refStream)) {
          throw new Error('SUBSYNC_REF_STREAM must be a positive, 1-based stream number');
        }
        const lockPath = process.env.SUBSYNC_LOCK_PATH || join(homedir(), '.config', 'subsync', '.subsyncarr.lock');
        releaseStartup = await reserveStartup(lockPath, deadline);
        if (!refLang || !refStream) {
          const matchLanguage = runSetting('autoAudio') ?? !refLang;
          const track = await selectAudio(
            videoPath,
            matchLanguage ? refLang || subLang : speechEngine === 'vosk' ? refLang : undefined,
            remainingTimeout(deadline),
            refStream,
            refLang && !matchLanguage ? 'first' : 'supported',
            speechEngine === 'vosk' ? String(model ?? defaultVoskModel()) : undefined,
          ).catch((error) => {
            if (!refLang || matchLanguage || currentSignal()?.aborted) throw error;
            onLog?.('Audio probe unavailable. Using the first audio stream.\n');
          });
          if (track) {
            refStream = String(track.index + 1);
            if (refLang && track.language && refLang !== track.language) {
              const selected = matchLanguage || track.modelFallback ? track.language : refLang;
              onLog?.(`Audio metadata is ${track.language}, configured language is ${refLang}. Using ${selected}.\n`);
              refLang = selected;
            } else {
              refLang ||= track.language || undefined;
            }
            onLog?.(`Selected audio stream ${refStream} (${refLang ?? 'unknown'})`);
          }
          if (!refLang)
            throw new Error('Cannot determine a supported audio language from metadata; set SUBSYNC_REF_LANG');
        }

        tempDir = await mkdtemp(join(dirname(outputPath), '.subsync-'));
        const tempOutput = join(tempDir, 'output.subsync.srt');

        if (repaired) replacement = null;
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
          remainingTimeout(deadline),
          onLog,
          [
            bridge,
            '--notify-ready',
            lockPath,
            ...(model ? ['--' + speechEngine + '-model', String(model)] : []),
            ...args,
          ],
          (line) => {
            releaseStartup?.();
            const name = line.trim().match(/^ready (.+)$/)?.[1];
            if (name) onModel?.(name);
          },
        );
        if (!isNonEmptyFile(tempOutput)) {
          throw Object.assign(new Error('SubSync did not produce a non-empty subtitle file'), { stdout, stderr });
        }
        await adjustTiming(tempOutput, videoPath, speechEngine, deadline, diagnostics, onLog, refStream);
        if (
          !publishSubtitle(tempOutput, outputPath, inputPath, deadline, {
            info: diagnostics,
            fit: stdout + '\n' + stderr,
          })
        ) {
          return {
            success: true,
            skipped: true,
            message: `Skipping ${outputPath} - already processed`,
            translation: await translate(),
          };
        }
        return {
          success: true,
          repaired,
          diagnostics,
          message: `Successfully processed: ${outputPath}`,
          translation: await translate(true),
          stdout: stdout || undefined,
          stderr: stderr || undefined,
        };
      },
      diagnostics,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const execError = error as { stdout?: string; stderr?: string };
    const isTimeout = /SIGTERM|timed out/i.test(message);
    return {
      success: false,
      diagnostics,
      invalidInput: error instanceof SubtitleInputError,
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
