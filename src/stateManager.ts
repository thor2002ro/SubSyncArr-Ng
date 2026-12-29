import type { ProcessingResult } from './helpers';
import type { Attempt, RunSettings } from './runSettings';
import EventEmitter from 'events';
import { SubsyncarrPlusDatabase, Run, FileResult, ProcessedFileRecord } from './database';
import { randomUUID } from 'crypto';
import { LogFileManager } from './logFileManager';
import * as path from 'path';
import { getEnabledEngines } from './config';

export class StateManager extends EventEmitter {
  private db: SubsyncarrPlusDatabase;
  interruptedId?: string;
  private currentRunId: string | null = null;
  private logFileManager: LogFileManager;

  constructor(dbPath: string) {
    super();
    this.db = new SubsyncarrPlusDatabase(dbPath);

    // Create log file manager in same directory as database
    const logDir = path.join(path.dirname(dbPath), 'logs');
    this.logFileManager = new LogFileManager(logDir);

    this.handleIncompleteRuns();
  }

  private handleIncompleteRuns(): void {
    // Find any runs that are still marked as 'running' from a previous session
    const history = this.db.getRunHistory(100);
    const incompleteRuns = history.filter((run) => run.status === 'running');

    incompleteRuns.forEach((run) => {
      console.log(`[${new Date().toISOString()}] Found incomplete run from previous session: ${run.id}`);
      this.interruptedId ??= run.id;
      this.db.updateRun(run.id, {
        status: 'interrupted',
        end_time: run.start_time, // Use start time since we don't know when it actually stopped
      });
      console.log(`[${new Date().toISOString()}] Marked run ${run.id} as interrupted`);
    });
  }

  // Run management
  startRun(
    totalFiles: number,
    enabledEngines: string[] = getEnabledEngines(),
    alreadySyncedCount: number = 0,
    settings: RunSettings = {},
  ): string {
    const runId = randomUUID();
    this.db.createRun(runId, totalFiles);
    this.db.saveRunSettings(runId, { ...settings, engines: enabledEngines });

    // Set the total number of engines that will run (total_files * enabled_engines)
    const totalEngines = settings.mode ? totalFiles : totalFiles * (settings.attempts?.length ?? enabledEngines.length);
    this.db.updateRun(runId, { total_engines: totalEngines, skipped: alreadySyncedCount });

    this.currentRunId = runId;

    // Start log file for this run
    this.logFileManager.startRun(runId);

    const run = this.db.getRun(runId)!;
    this.emit('run:started', run);
    return runId;
  }

  completeRun(runId: string): void {
    this.db.updateRun(runId, {
      end_time: Date.now(),
      status: 'completed',
    });

    // End log file for this run
    this.logFileManager.endRun(runId);

    if (this.currentRunId === runId) {
      this.currentRunId = null;
    }

    const run = this.db.getRun(runId)!;
    this.emit('run:completed', run);
  }

  cancelRun(runId: string): void {
    this.db.updateRun(runId, {
      end_time: Date.now(),
      status: 'cancelled',
    });

    // End log file for this run
    this.logFileManager.endRun(runId);

    if (this.currentRunId === runId) {
      this.currentRunId = null;
    }

    const run = this.db.getRun(runId)!;
    this.emit('run:cancelled', run);
  }

  incrementRunCounter(runId: string, field: 'completed' | 'skipped' | 'failed'): void {
    const run = this.db.getRun(runId)!;
    this.db.updateRun(runId, {
      [field]: run[field] + 1,
    });
  }

  incrementCompletedEngines(runId: string): void {
    const run = this.db.getRun(runId)!;
    this.db.updateRun(runId, {
      completed_engines: run.completed_engines + 1,
    });
  }

  // File management
  addFile(runId: string, filePath: string, videoPath: string | null): void {
    this.db.createFileResult(runId, filePath, videoPath);
  }

  addSkippedFiles(runId: string, filePaths: string[]): void {
    this.db.createSkippedFileResults(runId, filePaths);
  }

  updateFileStatus(
    runId: string,
    filePath: string,
    status: FileResult['status'],
    currentEngine?: string | null,
    videoPath?: string | null,
    message?: string,
  ): void {
    const updates: Partial<FileResult> = { status };
    if (message)
      updates.engines = JSON.stringify({
        all: { success: status !== 'error', skipped: status === 'skipped', message },
      });
    if (currentEngine !== undefined) {
      updates.current_engine = currentEngine;
    }
    if (videoPath !== undefined) {
      updates.video_path = videoPath;
    }

    this.db.updateFileResult(runId, filePath, updates);
    this.emitFileUpdate(runId, filePath);
  }

  updateFileEngine(
    runId: string,
    filePath: string,
    engine: string,
    result: ProcessingResult & { duration: number },
    attempt?: Attempt & { number: number },
    attemptCount?: number,
  ): void {
    const file = this.db.getFileResult(runId, filePath);

    if (file) {
      const engines = JSON.parse(file.engines);
      const prior = engines[engine];
      if (attempt) {
        const attempts = prior?.attempts ?? [];
        attempts.push({
          ...attempt,
          diagnostics: result.diagnostics,
          success: result.success,
          skipped: result.skipped,
          duration: result.duration,
          message: result.message.slice(-1024),
          translation: result.translation && {
            ...result.translation,
            message: result.translation.message.slice(-1024),
          },
        });
        const summary =
          result.skipped && !result.translation && prior && (!prior.skipped || prior.translation) ? prior : result;
        engines[engine] = { ...summary, duration: (prior?.duration ?? 0) + result.duration, attempts };
      } else engines[engine] = result;

      this.db.updateFileResult(runId, filePath, {
        engines: JSON.stringify(engines),
      });

      // An interrupted sequence must not pause an engine before its retries run.
      if (!result.skipped && result.success && !['health', 'repair'].includes(engine))
        this.db.recordEngineSuccess(filePath, engine);
      if (attempt && attempt.number === attemptCount) {
        for (const [name, outcome] of Object.entries<ProcessingResult>(engines)) {
          if (!outcome.skipped && !outcome.success && !outcome.invalidInput)
            this.db.recordEngineFailure(filePath, name);
        }
      } else if (
        !attempt &&
        !result.skipped &&
        !result.success &&
        !result.invalidInput &&
        !['health', 'repair'].includes(engine)
      ) {
        this.db.recordEngineFailure(filePath, engine);
      }

      this.emitFileUpdate(runId, filePath);
    }
  }

  private emitFileUpdate(runId: string, filePath: string): void {
    const file = this.db.getFileResult(runId, filePath);
    if (file) {
      const run = this.db.getRun(runId);
      this.emit('file:updated', { file, run });
    }
  }

  // Query methods
  getCurrentRun(): Run | null {
    return this.currentRunId ? this.db.getRun(this.currentRunId) : null;
  }

  getRunHistory(limit?: number): Run[] {
    return this.db.getRunHistory(limit);
  }

  getFileResults(runId: string, limit?: number, offset?: number): FileResult[] {
    return this.db.getFileResults(runId, limit, offset);
  }

  appendLog(runId: string, logMessage: string): void {
    // Write to log file instead of database
    this.logFileManager.appendLog(runId, logMessage);
  }

  getRunLogs(runId: string): string {
    // Read logs from file
    return this.logFileManager.readLog(runId);
  }

  getDatabase(): SubsyncarrPlusDatabase {
    return this.db;
  }

  getLogFileManager(): LogFileManager {
    return this.logFileManager;
  }

  // Engine skip logic methods
  getSkippedEngines(filePath: string): string[] {
    return this.db.getAllSkippedEngines(filePath);
  }

  shouldSkipEngine(filePath: string, engine: string): boolean {
    const tracking = this.db.getEngineFailureTracking(filePath, engine);
    return tracking ? tracking.is_skipped : false;
  }

  resetSkipStatus(filePath: string, engine?: string): void {
    this.db.resetEngineSkipStatus(filePath, engine);
  }

  getFailureStats() {
    return this.db.getFailureTrackingStats();
  }

  // Processed file tracking (survives external renames/moves, checks both video and srt)
  getProcessedRecord(filePath: string, engine: string): ProcessedFileRecord | null {
    return this.db.getProcessedRecord(filePath, engine);
  }

  markProcessed(
    filePath: string,
    engine: string,
    videoPath: string | null,
    videoFingerprint: string,
    srtFingerprint: string,
  ): void {
    this.db.recordProcessed(filePath, engine, videoPath, videoFingerprint, srtFingerprint);
  }

  close() {
    this.logFileManager.close();
    this.db.close();
  }
}
