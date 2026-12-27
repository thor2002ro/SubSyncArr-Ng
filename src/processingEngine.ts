import { standaloneHistory, translationPath } from './translationHistory';
import { runSetting, RunSettings, withRunSettings } from './runSettings';
import EventEmitter from 'events';
import { existsSync, renameSync, unlinkSync } from 'fs';
import { ScanConfig, getEnabledEngines, getScanConfig, getSuffixConfig } from './config';
import { findAllSrtFiles } from './findAllSrtFiles';
import { validateSrt } from './subtitleOutput';
import { findMatchingVideoFile, VideoCache } from './findMatchingVideoFile';
import { generateFfsubsyncSubtitles } from './generateFfsubsyncSubtitles';
import { generateAutosubsyncSubtitles } from './generateAutosubsyncSubtitles';
import { generateAlassSubtitles } from './generateAlassSubtitles';
import { generateSubsyncSubtitles } from './generateSubsyncSubtitles';
import { StateManager } from './stateManager';
import { buildOutputPath, isNonEmptyFile } from './helpers';
import { computeVideoFingerprint, computeSrtFingerprint } from './fingerprint';

export class ProcessingEngine extends EventEmitter {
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
    this.enabledEngines = initial.engines ?? getEnabledEngines();
    this.maxConcurrent = Number(initial.concurrency ?? parseInt(process.env.MAX_CONCURRENT_SYNC_TASKS || '1', 10)) || 1;
    this.replaceOriginalSubtitle = this.replaceOriginalRequested && this.enabledEngines.length === 1;
    const scanConfig = config || getScanConfig();
    this.log(`[${new Date().toISOString()}] Scanning for subtitle files...`);
    this.log(`[${new Date().toISOString()}] Scan paths: ${JSON.stringify(scanConfig.includePaths)}`);

    const {
      files: srtFiles,
      skippedCount,
      skippedFiles,
    } = await findAllSrtFiles(
      scanConfig,
      this.enabledEngines,
      typeof initial.translateTo === 'string' ? initial.translateTo : undefined,
      initial.force === true,
      this.stateManager?.getDatabase(),
    );
    this.emit('run:files_found', srtFiles, skippedCount, skippedFiles);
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
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < srtFiles.length) {
        const file = srtFiles[nextIndex++];
        await withRunSettings(settings(), () => this.processFile(file, videos));
      }
    };

    const workerCount = Math.min(this.maxConcurrent, srtFiles.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    this.log(`[${new Date().toISOString()}] All files processed`);
  }

  private async processFile(srtPath: string, videos: VideoCache): Promise<void> {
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

    const shouldDeleteOrphan = !runSetting('force') && process.env.DELETE_ORPHANED_SRT === 'true';
    let videoPath: string | null;
    try {
      videoPath = findMatchingVideoFile(srtPath, videos);
      // Never delete based on a cached directory listing.
      if (!videoPath && shouldDeleteOrphan) videoPath = findMatchingVideoFile(srtPath);
    } catch (error) {
      const message = `Cannot check for a matching video for ${srtPath}: ${String(error)}`;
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

      if (shouldDeleteOrphan) {
        try {
          if (existsSync(srtPath)) {
            unlinkSync(srtPath);
            const delMsg = `[${new Date().toISOString()}] 🗑 Deleted orphaned subtitle: ${fileName}`;
            this.log(delMsg);
            this.appendFileLog(srtPath, delMsg);
          }
          // Also remove any previously synced variants for this orphaned srt if they exist
          const suffixConfig = getSuffixConfig();
          for (const engine of Object.keys(suffixConfig)) {
            const suffix = suffixConfig[engine as keyof typeof suffixConfig] || engine;
            const syncedPath = buildOutputPath(srtPath, suffix);
            if (existsSync(syncedPath)) {
              unlinkSync(syncedPath);
              const delSyncedMsg = `[${new Date().toISOString()}] 🗑 Deleted orphaned synced subtitle: ${syncedPath.split('/').pop()}`;
              this.log(delSyncedMsg);
              this.appendFileLog(srtPath, delSyncedMsg);
            }
          }
          this.emit('file:no_video', { srtPath, deleted: true });
        } catch (error) {
          const failDelMsg = `[${new Date().toISOString()}] ✗ Failed to delete orphaned subtitle ${fileName}: ${error instanceof Error ? error.message : String(error)}`;
          this.log(failDelMsg);
          this.appendFileLog(srtPath, failDelMsg);
          this.emit('file:no_video', { srtPath, deleted: false });
        }
      } else {
        this.emit('file:no_video', { srtPath, deleted: false });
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
    for (const engine of this.enabledEngines) {
      // Check cancellation before each engine
      if (this.cancelledFiles.has(srtPath)) {
        const skipMsg = `[${new Date().toISOString()}] Skipped (cancelled): ${fileName}`;
        this.log(skipMsg);
        this.appendFileLog(srtPath, skipMsg);
        this.emit('file:skipped', { srtPath, reason: 'cancelled' });
        return;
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
          const skipMsg = `[${new Date().toISOString()}] ⊘ Skipping ${engine} (already processed, video & subtitle unchanged): ${fileName}`;
          this.log(skipMsg);
          this.appendFileLog(srtPath, skipMsg);
          this.emit('file:engine_completed', {
            srtPath,
            engine,
            result: {
              success: true,
              duration: 0,
              message: 'Already processed (unchanged)',
              skipped: true,
            },
          });
          continue;
        }
      }

      // Check if engine should be skipped due to consecutive failures
      if (!runSetting('force') && this.stateManager?.shouldSkipEngine(srtPath, engine)) {
        const consecMsg = `[${new Date().toISOString()}] ⊘ Skipping ${engine} (3+ consecutive failures): ${fileName}`;
        this.log(consecMsg);
        this.appendFileLog(srtPath, consecMsg);
        this.emit('file:engine_completed', {
          srtPath,
          engine,
          result: {
            success: false,
            duration: 0,
            message: 'Skipped due to 3+ consecutive failures',
            skipped: true,
          },
        });
        continue;
      }

      const engStartMsg = `[${new Date().toISOString()}] Starting ${engine} for: ${fileName}`;
      this.log(engStartMsg);
      this.appendFileLog(srtPath, engStartMsg);
      this.emit('file:engine_started', { srtPath, engine });

      const startTime = Date.now();
      let result;

      const onEngineLog = (chunk: string) => {
        const clean = chunk.replace(/\r/g, '\n');
        const lines = clean.split('\n').filter((l) => l.trim().length > 0);
        for (const line of lines) {
          this.appendFileLog(srtPath, `[${engine}] ${line}`);
        }
      };

      try {
        if (this.replaceOriginalSubtitle) await getSrtFingerprint();
        switch (engine) {
          case 'ffsubsync':
            result = await generateFfsubsyncSubtitles(srtPath, videoPath, onEngineLog);
            break;
          case 'autosubsync':
            result = await generateAutosubsyncSubtitles(srtPath, videoPath, onEngineLog);
            break;
          case 'alass':
            result = await generateAlassSubtitles(srtPath, videoPath, onEngineLog);
            break;
          case 'subsync': {
            const replacement =
              destination && this.replaceOriginalSubtitle
                ? { source: await getSrtFingerprint(), video: await getVideoFingerprint() }
                : null;
            result = await generateSubsyncSubtitles(srtPath, videoPath, onEngineLog, history, replacement);
            if (destination && result.translation?.success && replacement) {
              resumeReplacement = !!history.getTranslation(destination)?.pending;
            }
            break;
          }
          default:
            continue;
        }

        const duration = Date.now() - startTime;

        if (result.translation) {
          this.log(result.translation.message);
          if (!result.translation.skipped) {
            if (result.translation.success) translated = true;
            else failed = true;
          }
        }
        if (!result.skipped && !result.success) failed = true;

        // Record success in processed_files with dual fingerprint (video + srt)
        if (result.success && this.stateManager && !this.replaceOriginalSubtitle) {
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
          this.emit('file:engine_completed', {
            srtPath,
            engine,
            result: { ...result, duration },
          });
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

        this.emit('file:engine_completed', {
          srtPath,
          engine,
          result: { ...result, duration },
        });
      } catch (error) {
        failed = true;

        const duration = Date.now() - startTime;
        const engFailMsg = `[${new Date().toISOString()}] ✗ ${engine} failed (${(duration / 1000).toFixed(1)}s): ${fileName}`;
        this.log(engFailMsg);
        this.appendFileLog(srtPath, engFailMsg);
        const errMsg = error instanceof Error ? error.message : String(error);
        this.log(`[${new Date().toISOString()}]   Error: ${errMsg}`);
        this.appendFileLog(srtPath, `[${engine}] Error: ${errMsg}`);

        this.emit('file:engine_completed', {
          srtPath,
          engine,
          result: {
            success: false,
            message: errMsg,
            duration,
          },
        });
      }
    }

    if (failed) {
      const message = `Processing failed for: ${fileName}. See individual engine and translation results.`;
      this.log(message);
      this.appendFileLog(srtPath, message);
      this.emit('file:failed', { srtPath });
    } else if (anyEngineSucceeded || translated || resumeReplacement) {
      if ((anyEngineSucceeded || resumeReplacement) && this.replaceOriginalSubtitle) {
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
    this.emit('file:skip_requested', { filePath });
  }

  stopAllProcessing(allFiles: string[]): void {
    this.log(`[${new Date().toISOString()}] Stop requested - cancelling all remaining files`);
    allFiles.forEach((file) => this.cancelledFiles.add(file));
  }

  reset(): void {
    this.cancelledFiles.clear();
    this.clearLogs();
    this.fileLogs.clear();
    this.fileLogSize = 0;
  }
}
