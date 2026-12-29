import { inspectSubtitle, repairCopy } from './subtitleEncoding';
import { Diagnostics } from './subtitleAnalysis';
import { standaloneHistory, translationPath } from './translationHistory';
import {
  Attempt,
  attemptSettings,
  enginesForRun,
  TRANSLATION_LANGUAGES,
  currentSignal,
  runSetting,
  RunSettings,
  withRunSettings,
} from './runSettings';
import EventEmitter from 'events';
import { dirname, basename, join } from 'path';
import { existsSync, renameSync, mkdtempSync, lstatSync } from 'fs';
import { ScanConfig, getEnabledEngines, getScanConfig, getSuffixConfig } from './config';
import { findAllSrtFiles } from './findAllSrtFiles';
import { validateSrt } from './subtitleOutput';
import { findMatchingVideoFile, VideoCache } from './findMatchingVideoFile';
import { generateFfsubsyncSubtitles } from './generateFfsubsyncSubtitles';
import { generateAutosubsyncSubtitles, isForcedSubtitle } from './generateAutosubsyncSubtitles';
import { generateAlassSubtitles } from './generateAlassSubtitles';
import { generateSubsyncSubtitles } from './generateSubsyncSubtitles';
import { StateManager } from './stateManager';
import { buildOutputPath, isNonEmptyFile, ProcessingResult } from './helpers';
import { computeVideoFingerprint, computeSrtFingerprint } from './fingerprint';

export class ProcessingEngine extends EventEmitter {
  private interrupted = false;
  interrupt() {
    this.interrupted = true;
    for (const { controller } of this.workers.values()) controller.abort();
  }

  private workers = new Map<string, { controller: AbortController; duration: number }>();
  private elapsed = 0;
  private samples = 0;
  private remaining = 0;
  private previewRows?: { path: string; action: string }[];

  metrics() {
    return {
      workers: this.workers.size,
      capacity: this.maxConcurrent,
      etaMs:
        this.samples && this.remaining
          ? Math.round(((this.elapsed / this.samples) * this.remaining) / Math.min(this.remaining, this.maxConcurrent))
          : null,
    };
  }

  async preview(config: ScanConfig | undefined, settings: RunSettings) {
    const dry = new ProcessingEngine();
    dry.stateManager = this.stateManager;
    dry.previewRows = [];
    await dry.processRun(config, () => settings);
    return dry.previewRows;
  }

  private cancelledFiles: Set<string> = new Set();
  private maxConcurrent: number;
  private enabledEngines: string[];
  private logBuffer: string[] = [];
  private maxLogBufferSize: number;
  private fileLogSize = 0;
  private fileLogs: Map<string, string[]> = new Map();
  private replaceOriginalRequested: boolean;
  private replaceOriginalSubtitle: boolean;
  public stateManager?: StateManager;

  constructor() {
    super();
    this.maxConcurrent = parseInt(process.env.MAX_CONCURRENT_SYNC_TASKS || '1', 10);
    this.enabledEngines = getEnabledEngines();
    this.maxLogBufferSize = parseInt(process.env.LOG_BUFFER_SIZE || '1000', 10);
    this.replaceOriginalRequested = process.env.REPLACE_ORIGINAL_SUBTITLE === 'true';
    this.replaceOriginalSubtitle = this.replaceOriginalRequested && this.enabledEngines.length === 1;
  }

  private log(message: string): void {
    if (this.previewRows) return;
    console.log(message);

    // Ring buffer - remove oldest if at capacity
    if (this.logBuffer.length >= this.maxLogBufferSize) {
      this.logBuffer.shift(); // Remove oldest
    }

    this.logBuffer.push(message);
    this.emit('log', message);
  }

  private appendFileLog(srtPath: string, message: string): void {
    message = message.slice(-4096);
    const logs = this.fileLogs.get(srtPath) || [];
    if (logs.length >= 300) this.fileLogSize -= logs.shift()!.length + 64;
    logs.push(message);
    this.fileLogSize += message.length + 64;
    this.fileLogs.delete(srtPath);
    this.fileLogs.set(srtPath, logs);
    while (this.fileLogSize > 512 * 1024) {
      const [oldestPath, oldestLogs] = this.fileLogs.entries().next().value!;
      this.fileLogSize -= oldestLogs.shift()!.length + 64;
      if (oldestLogs.length === 0) this.fileLogs.delete(oldestPath);
    }
    this.emit('file:log', { srtPath, log: message });
  }

  getFileLogs(srtPath: string): string[] {
    return this.fileLogs.get(srtPath) || [];
  }

  getLogs(): string[] {
    return [...this.logBuffer];
  }

  clearLogs(): void {
    this.logBuffer = [];
  }

  async processRun(config?: ScanConfig, settings: () => RunSettings = () => ({})): Promise<void> {
    const initial = settings();
    this.enabledEngines = enginesForRun(initial);
    this.maxConcurrent = Number(initial.concurrency ?? parseInt(process.env.MAX_CONCURRENT_SYNC_TASKS || '1', 10)) || 1;
    this.replaceOriginalSubtitle = this.replaceOriginalRequested && this.enabledEngines.length === 1;
    const scanConfig = config || getScanConfig();
    this.log(`[${new Date().toISOString()}] Scanning for subtitle files...`);
    this.log(`[${new Date().toISOString()}] Scan paths: ${JSON.stringify(scanConfig.includePaths)}`);

    const {
      files: srtFiles,
      skippedCount,
      skippedFiles,
      scanErrors = [],
    } = await findAllSrtFiles(
      scanConfig,
      this.enabledEngines,
      typeof initial.translateTo === 'string' ? initial.translateTo : undefined,
      initial.force === true || !!initial.mode,
      this.stateManager?.getDatabase(),
      initial.attempts?.some(
        (step) => step.engine === 'autosubsync' && (step.settings.autoSkipForced ?? initial.autoSkipForced) === false,
      )
        ? false
        : initial.autoSkipForced,
      !!initial.mode,
    );
    this.emit('run:files_found', [...srtFiles, ...scanErrors.map((e) => e.path)], skippedCount, skippedFiles);
    for (const path of skippedFiles)
      this.previewRows?.push({ path, action: 'Skip · already synced or excluded by engine rules' });
    for (const { path, message } of scanErrors) {
      this.log(message);
      this.appendFileLog(path, message);
      this.previewRows?.push({ path, action: message });
      if (initial.mode && !this.previewRows)
        this.emit('file:engine_completed', {
          srtPath: path,
          engine: initial.mode,
          result: { success: false, message, duration: 0 },
        });
      this.emit('file:failed', { srtPath: path });
    }
    this.log(
      `[${new Date().toISOString()}] Found ${srtFiles.length} subtitle files to process (${skippedCount} already synced)`,
    );

    // Keep up to maxConcurrent files in flight at all times: each worker pulls the next
    // file off the shared queue as soon as it finishes, instead of waiting for an entire
    // fixed-size batch to drain (which stalls idle slots behind the slowest file in a batch).
    this.log(`[${new Date().toISOString()}] Processing with concurrency: ${this.maxConcurrent}`);
    this.log(`[${new Date().toISOString()}] Enabled engines: ${this.enabledEngines.join(', ')}`);
    if (this.replaceOriginalRequested && !this.replaceOriginalSubtitle) {
      this.log(`[${new Date().toISOString()}] REPLACE_ORIGINAL_SUBTITLE ignored: exactly one engine must be enabled`);
    }

    const videos: VideoCache = new Map();
    if (initial.force) this.log('Force run enabled. Existing outputs will be replaced after validation.');
    this.remaining = srtFiles.length;
    this.elapsed = this.samples = 0;
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (!this.interrupted && nextIndex < srtFiles.length) {
        const file = srtFiles[nextIndex++];
        const controller = new AbortController();
        const worker = { controller, duration: 0 };
        this.workers.set(file, worker);
        try {
          const snapshot = settings();
          await withRunSettings(snapshot, () => this.processFile(file, videos, snapshot), controller.signal);
        } catch (error) {
          if (this.interrupted) return;
          if (controller.signal.aborted) this.emit('file:skipped', { srtPath: file, reason: 'cancelled' });
          else {
            const message = `Failed ${file}: ${String(error)}`;
            this.log(message);
            this.appendFileLog(file, message);
            this.previewRows?.push({ path: file, action: message });
            this.emit('file:failed', { srtPath: file });
          }
        } finally {
          this.workers.delete(file);
          this.remaining--;
          if (!controller.signal.aborted && worker.duration > 0) {
            this.elapsed += worker.duration;
            this.samples++;
          }
        }
      }
    };

    const workerCount = Math.min(this.maxConcurrent, srtFiles.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    this.log(`[${new Date().toISOString()}] All files processed`);
  }

  private async processFile(srtPath: string, videos: VideoCache, snapshot: RunSettings): Promise<void> {
    const fileName = srtPath.split('/').pop() || srtPath;
    const startMsg = `[${new Date().toISOString()}] Processing: ${fileName}`;
    this.log(startMsg);
    this.appendFileLog(srtPath, startMsg);

    // Check if cancelled
    if (this.cancelledFiles.has(srtPath)) {
      const skipMsg = `[${new Date().toISOString()}] Skipped (cancelled): ${fileName}`;
      this.log(skipMsg);
      this.appendFileLog(srtPath, skipMsg);
      this.emit('file:skipped', { srtPath, reason: 'cancelled' });
      return;
    }

    if (snapshot.mode) {
      const mode = snapshot.mode;
      const diagnostics: Diagnostics = {};
      const start = Date.now();
      this.emit('file:started', { srtPath, videoPath: null });
      let success = true;
      let message: string;
      try {
        const subtitle = await inspectSubtitle(srtPath, diagnostics);
        currentSignal()?.throwIfAborted();
        const changes = diagnostics.repairs?.length || diagnostics.encoding;
        message = changes ? 'Repair available' : 'No repairs needed';
        if (mode === 'repair' && changes) {
          message = this.previewRows ? 'Would save repaired copy' : 'Saved ' + (await repairCopy(srtPath, subtitle));
        }
        for (const finding of [...diagnostics.repairs!, ...diagnostics.warnings!])
          message += ' · ' + finding.kind + ': ' + finding.count;
      } catch (error) {
        currentSignal()?.throwIfAborted();
        success = false;
        message =
          (error as NodeJS.ErrnoException).code === 'EEXIST'
            ? 'Repaired copy already exists. Kept both files.'
            : (error as Error).message;
      }
      this.previewRows?.push({ path: srtPath, action: message });
      if (this.previewRows) return;
      this.log(`[${mode}] ${fileName} · ${message}`);
      this.appendFileLog(srtPath, message);
      this.emit('file:engine_completed', {
        srtPath,
        engine: mode,
        result: { success, message, diagnostics, duration: Date.now() - start },
      });
      this.emit(success ? 'file:completed' : 'file:failed', { srtPath });
      return;
    }

    const quarantineOrphan = !runSetting('force') && process.env.DELETE_ORPHANED_SRT === 'true';
    let videoPath: string | null;
    try {
      videoPath = findMatchingVideoFile(srtPath, videos);
      // Never quarantine based on a cached directory listing.
      if (!videoPath && quarantineOrphan) videoPath = findMatchingVideoFile(srtPath);
    } catch (error) {
      const message = `Cannot check for a matching video for ${srtPath}: ${String(error)}`;
      this.previewRows?.push({ path: srtPath, action: message });
      this.log(message);
      this.appendFileLog(srtPath, message);
      this.emit('file:failed', { srtPath });
      return;
    }

    this.emit('file:started', { srtPath, videoPath });

    if (!videoPath) {
      const noVideoMsg = `[${new Date().toISOString()}] No matching video found for: ${fileName}`;
      this.log(noVideoMsg);
      this.appendFileLog(srtPath, noVideoMsg);

      if (this.previewRows) {
        this.previewRows.push({
          path: srtPath,
          action: quarantineOrphan ? 'Quarantine source and synced copies' : 'No matching video · keep',
        });
        return;
      }
      if (quarantineOrphan) {
        currentSignal()?.throwIfAborted();
        const folder = mkdtempSync(join(dirname(srtPath), '.subsync-orphan-'));
        const suffixes = getSuffixConfig();
        const copies = new Set(Object.values(suffixes).map((suffix) => buildOutputPath(srtPath, suffix)));
        for (const language of TRANSLATION_LANGUAGES) {
          const translated = translationPath(srtPath, suffixes.subsync, language);
          if (existsSync(translated) && this.stateManager?.getDatabase().getTranslation(translated))
            copies.add(translated);
        }
        copies.delete(srtPath);
        for (const file of [...copies, srtPath]) {
          if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
          renameSync(file, join(folder, basename(file)));
        }
        const message = `Quarantined orphan and synced copies in ${folder}`;
        this.log(message);
        this.appendFileLog(srtPath, message);
        this.emit('file:no_video', { srtPath, quarantined: true, message });
      } else {
        this.emit('file:no_video', { srtPath, quarantined: false, message: noVideoMsg });
      }
      return;
    }

    const foundVideoMsg = `[${new Date().toISOString()}] Found video: ${videoPath.split('/').pop()}`;
    this.log(foundVideoMsg);
    this.appendFileLog(srtPath, foundVideoMsg);

    // Lazily fingerprint the video (size + 1MB head/tail sample)
    let videoFingerprint: string | null = null;
    const getVideoFingerprint = async (): Promise<string> => {
      if (videoFingerprint === null) {
        videoFingerprint = await computeVideoFingerprint(videoPath);
      }
      return videoFingerprint;
    };

    // Lazily fingerprint the SRT file
    let srtFingerprint: string | null = null;
    const getSrtFingerprint = async (): Promise<string> => {
      if (srtFingerprint === null) {
        srtFingerprint = await computeSrtFingerprint(srtPath);
      }
      return srtFingerprint;
    };

    // Process with each enabled engine
    let anyEngineSucceeded = false;
    let failed = false;
    let translated = false;
    const history = this.stateManager?.getDatabase() ?? standaloneHistory;
    const target = runSetting('translateTo');
    const destination =
      target && this.enabledEngines.includes('subsync')
        ? translationPath(srtPath, getSuffixConfig().subsync, String(target))
        : undefined;
    let resumeReplacement = false;
    let repaired = false;
    const fallback = !!snapshot.attempts || runSetting('fallback') === true;
    let satisfied = false;
    let invalidInput = false;
    const preview = this.previewRows;

    const steps: Attempt[] = snapshot.attempts ?? this.enabledEngines.map((engine) => ({ engine, settings: {} }));
    const paused = new Map<string, boolean>();
    for (const [index, step] of steps.entries()) {
      const { engine } = step;
      const attempt = snapshot.attempts
        ? { engine, number: index + 1, settings: attemptSettings(snapshot, step) }
        : undefined;
      const prefix = attempt ? `Attempt ${index + 1}/${steps.length} · ` : '';
      const tuning = attempt ? ` ${JSON.stringify(attempt.settings)}` : '';
      const finish = (result: ProcessingResult & { duration: number }) => {
        this.emit('file:engine_completed', { srtPath, engine, result, ...(attempt ? { attempt } : {}) });
      };
      // Check cancellation before each engine
      if (this.cancelledFiles.has(srtPath)) {
        const skipMsg = `[${new Date().toISOString()}] Skipped (cancelled): ${fileName}`;
        this.log(skipMsg);
        this.appendFileLog(srtPath, skipMsg);
        this.emit('file:skipped', { srtPath, reason: 'cancelled' });
        return;
      }

      if (invalidInput) {
        finish({
          success: true,
          skipped: true,
          duration: 0,
          message: 'Skipped because the source subtitle is invalid',
        });
        continue;
      }
      if (fallback && satisfied) {
        finish({ success: true, skipped: true, duration: 0, message: 'Earlier engine succeeded' });
        continue;
      }
      // Check if this engine already processed this exact video & srt combination
      // (handles external tools like Bazarr that rename/replace output file,
      // while detecting if Bazarr updated the subtitle with a better version)
      const processedRecord = !runSetting('force') && this.stateManager?.getProcessedRecord(srtPath, engine);
      if (processedRecord) {
        const vFingerprint = await getVideoFingerprint();
        const sFingerprint = await getSrtFingerprint();
        const suffixConfig = getSuffixConfig();
        const suffix = suffixConfig[engine as keyof typeof suffixConfig] || engine;
        const outputPath = buildOutputPath(srtPath, suffix);
        // A present but invalid output needs repair. A missing output can have
        // been consumed by Bazarr, so retain the fingerprint anti-loop rule.
        const invalidOutput = existsSync(outputPath) && !isNonEmptyFile(outputPath);
        const translation = engine === 'subsync' && destination ? history.getTranslation(destination) : undefined;
        const needsTranslation =
          engine === 'subsync' &&
          destination &&
          !(
            this.replaceOriginalSubtitle &&
            !existsSync(outputPath) &&
            isNonEmptyFile(destination) &&
            translation?.synced === sFingerprint &&
            !translation.retry &&
            !translation.pending
          );

        if (
          !needsTranslation &&
          !invalidOutput &&
          vFingerprint === processedRecord.video_fingerprint &&
          (!processedRecord.srt_fingerprint || sFingerprint === processedRecord.srt_fingerprint)
        ) {
          if (fallback) failed = false;
          satisfied = true;
          preview?.push({ path: srtPath, action: `${prefix}Skip ${engine} · unchanged` });
          const skipMsg = `[${new Date().toISOString()}] ⊘ Skipping ${engine} (already processed, video & subtitle unchanged): ${fileName}`;
          this.log(skipMsg);
          this.appendFileLog(srtPath, skipMsg);
          finish({
            success: true,
            duration: 0,
            message: 'Already processed (unchanged)',
            skipped: true,
          });
          continue;
        }
      }

      // Check if engine should be skipped due to consecutive failures
      if (!paused.has(engine))
        paused.set(
          engine,
          !runSetting('force') && !runSetting('retry') && !!this.stateManager?.shouldSkipEngine(srtPath, engine),
        );
      if (paused.get(engine)) {
        preview?.push({ path: srtPath, action: `${prefix}Skip ${engine} · repeated failures` });
        const consecMsg = `[${new Date().toISOString()}] ⊘ Skipping ${engine} (3+ consecutive failures): ${fileName}`;
        this.log(consecMsg);
        this.appendFileLog(srtPath, consecMsg);
        finish({
          success: false,
          duration: 0,
          message: 'Skipped due to 3+ consecutive failures',
          skipped: true,
        });
        continue;
      }

      if (preview) {
        if (
          engine === 'autosubsync' &&
          isForcedSubtitle(srtPath) &&
          (step.settings.autoSkipForced ??
            runSetting('autoSkipForced') ??
            process.env.AUTOSUBSYNC_SKIP_FORCED !== 'false')
        ) {
          preview.push({ path: srtPath, action: prefix + 'Skip autosubsync · forced subtitles' });
          continue;
        }
        const suffixes = getSuffixConfig();
        const output = buildOutputPath(srtPath, suffixes[engine as keyof typeof suffixes] || engine);
        const exists = isNonEmptyFile(output);
        const skip = exists && !runSetting('force');
        const action = skip ? 'Reuse' : exists ? 'Overwrite' : 'Create';
        const translation = engine === 'subsync' && destination ? history.getTranslation(destination) : undefined;
        const translate =
          engine === 'subsync' && destination
            ? ` · ${isNonEmptyFile(destination) ? (runSetting('force') ? 'overwrite translation' : 'check or refresh') : 'translate to'} ${destination}`
            : '';
        if (skip && fallback) satisfied = true;
        preview.push({
          path: srtPath,
          action: `${prefix || (fallback ? 'Fallback order · ' : '')}${engine}${tuning}: ${action} ${output}${translate}${this.replaceOriginalSubtitle && (!skip || translation?.pending) ? ' · replace original on success unless input is repaired' : ''}`,
        });
        continue;
      }
      const engStartMsg = `[${new Date().toISOString()}] ${prefix}Starting ${engine}${tuning} for: ${fileName}`;
      this.log(engStartMsg);
      this.appendFileLog(srtPath, engStartMsg);
      this.emit('file:engine_started', { srtPath, engine });

      const startTime = Date.now();

      const onEngineLog = (chunk: string, event?: 'repair') => {
        if (event === 'repair') this.log(`[${prefix}${engine}] ${chunk}`);
        const clean = chunk.replace(/\r/g, '\n');
        const lines = clean.split('\n').filter((l) => l.trim().length > 0);
        for (const line of lines) {
          this.appendFileLog(srtPath, `[${prefix}${engine}] ${line}`);
        }
      };

      try {
        if (this.replaceOriginalSubtitle) await getSrtFingerprint();
        const result = await withRunSettings(
          { ...snapshot, ...step.settings },
          async () => {
            switch (engine) {
              case 'ffsubsync':
                return generateFfsubsyncSubtitles(srtPath, videoPath, onEngineLog);
              case 'autosubsync':
                return generateAutosubsyncSubtitles(srtPath, videoPath, onEngineLog);
              case 'alass':
                return generateAlassSubtitles(srtPath, videoPath, onEngineLog);
              case 'subsync': {
                const replacement =
                  destination && this.replaceOriginalSubtitle
                    ? { source: await getSrtFingerprint(), video: await getVideoFingerprint() }
                    : null;
                const result = await generateSubsyncSubtitles(
                  srtPath,
                  videoPath,
                  onEngineLog,
                  history,
                  replacement,
                  (name) => {
                    if (attempt) {
                      if (attempt.settings.speechEngine === 'vosk') attempt.settings.voskModel = name;
                      else if (attempt.settings.speechEngine === 'whisper') attempt.settings.whisperModel = name;
                    }
                  },
                );
                if (destination && result.translation?.success && replacement) {
                  resumeReplacement = !!history.getTranslation(destination)?.pending;
                }
                return result;
              }
              default:
                throw new Error(`Unsupported engine: ${engine}`);
            }
          },
          currentSignal(),
        );
        currentSignal()?.throwIfAborted();
        const duration = Date.now() - startTime;
        if (result.repaired) repaired = true;
        if (result.invalidInput) invalidInput = true;
        if (!result.skipped || (result.translation && !result.translation.skipped))
          this.workers.get(srtPath)!.duration += duration;

        if (fallback && result.success && !result.unsupported) {
          failed = false;
          satisfied = true;
        }
        if (result.translation) {
          this.log(result.translation.message);
          if (!result.translation.skipped) {
            if (result.translation.success) translated = true;
            else failed = true;
          }
        }
        if (!result.skipped && !result.success) failed = true;

        // Record success in processed_files with dual fingerprint (video + srt)
        if (result.success && !result.unsupported && this.stateManager && (!this.replaceOriginalSubtitle || repaired)) {
          this.stateManager.markProcessed(
            srtPath,
            engine,
            videoPath,
            await getVideoFingerprint(),
            await getSrtFingerprint(),
          );
        }

        // If this engine was skipped (already processed or skipped by rule), log and continue
        if (result.skipped) {
          const skipResultMsg = `[${new Date().toISOString()}] ⊘ ${engine} skipped (${result.message || 'already processed'}): ${fileName}`;
          this.log(skipResultMsg);
          this.appendFileLog(srtPath, skipResultMsg);
          finish({ ...result, duration });
          continue;
        }

        const status = result.success ? '✓' : '✗';
        const engDoneMsg = `[${new Date().toISOString()}] ${status} ${engine} completed (${(duration / 1000).toFixed(1)}s): ${fileName}`;
        this.log(engDoneMsg);
        this.appendFileLog(srtPath, engDoneMsg);
        if (!result.success) {
          if (result.message) {
            this.log(`[${new Date().toISOString()}]   Error: ${result.message}`);
            this.appendFileLog(srtPath, `[${engine}] Error: ${result.message}`);
          }
          if (result.stderr) {
            this.log(`[${new Date().toISOString()}]   Stderr tail: ${result.stderr.trimEnd().slice(-4000)}`);
          }
        }

        if (result.success) {
          anyEngineSucceeded = true;
        }

        finish({ ...result, duration });
      } catch (error) {
        failed = true;

        currentSignal()?.throwIfAborted();
        const duration = Date.now() - startTime;
        this.workers.get(srtPath)!.duration += duration;
        const engFailMsg = `[${new Date().toISOString()}] ✗ ${engine} failed (${(duration / 1000).toFixed(1)}s): ${fileName}`;
        this.log(engFailMsg);
        this.appendFileLog(srtPath, engFailMsg);
        const errMsg = error instanceof Error ? error.message : String(error);
        this.log(`[${new Date().toISOString()}]   Error: ${errMsg}`);
        this.appendFileLog(srtPath, `[${engine}] Error: ${errMsg}`);

        finish({
          success: false,
          message: errMsg,
          duration,
        });
      }
    }

    currentSignal()?.throwIfAborted();
    if (failed) {
      const message = `Processing failed for: ${fileName}. See individual engine and translation results.`;
      this.log(message);
      this.appendFileLog(srtPath, message);
      this.emit('file:failed', { srtPath });
    } else if (anyEngineSucceeded || translated || resumeReplacement) {
      if ((anyEngineSucceeded || resumeReplacement) && this.replaceOriginalSubtitle && !repaired) {
        const engine = this.enabledEngines[0];
        const suffixConfig = getSuffixConfig();
        const suffix = suffixConfig[engine as keyof typeof suffixConfig] || engine;
        const outputPath = buildOutputPath(srtPath, suffix);

        try {
          const record = destination && resumeReplacement ? history.getTranslation(destination) : undefined;
          if (
            record?.pending &&
            (record.pending.video !== (await computeVideoFingerprint(videoPath)) ||
              record.synced !== (await computeSrtFingerprint(outputPath)))
          )
            throw new Error('Source, video or sync output changed. Review before forcing another run.');
          validateSrt(outputPath);
          const expectedSource = record?.pending?.source ?? srtFingerprint;
          if (expectedSource !== (await computeSrtFingerprint(srtPath))) {
            throw new Error('Original subtitle changed during processing. Kept both files.');
          }
          currentSignal()?.throwIfAborted();
          renameSync(outputPath, srtPath);
          if (destination && record) history.saveTranslation(destination, { ...record, pending: null });
          srtFingerprint = null;
          if (this.stateManager) {
            this.stateManager.markProcessed(
              srtPath,
              engine,
              videoPath,
              await getVideoFingerprint(),
              await getSrtFingerprint(),
            );
          }
          const replaceMsg = `[${new Date().toISOString()}] ✓ Replaced original subtitle with ${engine} output: ${fileName}`;
          this.log(replaceMsg);
          this.appendFileLog(srtPath, replaceMsg);
        } catch (error) {
          currentSignal()?.throwIfAborted();
          const replaceFailMsg = `[${new Date().toISOString()}] ✗ Failed to replace original subtitle: ${error instanceof Error ? error.message : String(error)}`;
          this.log(replaceFailMsg);
          this.appendFileLog(srtPath, replaceFailMsg);
          this.emit('file:failed', { srtPath });
          return;
        }
      }

      const finishMsg = `[${new Date().toISOString()}] ✓ Completed successfully for: ${fileName}`;
      this.log(finishMsg);
      this.appendFileLog(srtPath, finishMsg);
      this.emit('file:completed', { srtPath });
    } else {
      const skipAllMsg = `[${new Date().toISOString()}] ⊘ All engines skipped: ${fileName}`;
      this.log(skipAllMsg);
      this.appendFileLog(srtPath, skipAllMsg);
      this.emit('file:skipped', { srtPath, reason: 'all_engines_skipped' });
    }
  }

  skipFile(filePath: string): void {
    this.cancelledFiles.add(filePath);
    this.workers.get(filePath)?.controller.abort();
    this.emit('file:skip_requested', { filePath });
  }

  stopAllProcessing(allFiles: string[]): void {
    this.log(`[${new Date().toISOString()}] Stop requested - cancelling all remaining files`);
    for (const { controller } of this.workers.values()) controller.abort();
    allFiles.forEach((file) => this.cancelledFiles.add(file));
  }

  reset(): void {
    this.interrupted = false;
    this.cancelledFiles.clear();
    this.clearLogs();
    this.fileLogs.clear();
    this.fileLogSize = 0;
  }
}
