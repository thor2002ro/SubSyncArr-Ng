import type { ProcessingResult } from './helpers';
import { Attempt, enginesForRun, RunSettings } from './runSettings';
import { ProcessingEngine } from './processingEngine';
import { StateManager } from './stateManager';
import { getEnabledEngines, ScanConfig, validateOutputSuffixes } from './config';
import { Run } from './database';
import { once } from 'events';

export class ProcessingCoordinator {
  private processingPromise: Promise<void> | null = null;
  private runSettings: RunSettings = {};
  private currentRunId: string | null = null;
  private stopRequested = false;
  private shuttingDown = false;

  async shutdown() {
    this.shuttingDown = true;
    this.engine.interrupt();
    await this.processingPromise;
  }

  constructor(
    public engine: ProcessingEngine,
    private stateManager: StateManager,
  ) {
    // Inject stateManager into engine so it can check skip status
    this.engine.stateManager = this.stateManager;

    this.setupEventHandlers();
  }

  private setupEventHandlers() {
    this.engine.on('log', (message: string) => {
      if (this.currentRunId) {
        this.stateManager.appendLog(this.currentRunId, message);
      }
    });

    this.engine.on('run:files_found', (files: string[], skippedCount: number, skippedFiles: string[] = []) => {
      this.currentRunId = this.stateManager.startRun(
        files.length,
        this.runSettings.engines ?? getEnabledEngines(),
        skippedCount,
        this.runSettings,
      );

      if (this.stopRequested) this.engine.stopAllProcessing(files);
      // Record pre-skipped files in database so they are visible when viewing skipped files in UI
      if (skippedFiles.length > 0) {
        this.stateManager.addSkippedFiles(this.currentRunId!, skippedFiles);
      }

      // Add all files to database as pending (video matching happens during processing)
      for (const filePath of files) {
        this.stateManager.addFile(this.currentRunId!, filePath, null);
      }
    });

    this.engine.on('file:started', ({ srtPath, videoPath }: { srtPath: string; videoPath: string | null }) => {
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'processing', null, videoPath);
      }
    });

    this.engine.on('file:engine_started', ({ srtPath, engine }: { srtPath: string; engine: string }) => {
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'processing', engine);
      }
    });

    this.engine.on(
      'file:engine_completed',
      ({
        srtPath,
        engine,
        result,
        attempt,
      }: {
        srtPath: string;
        engine: string;
        attempt?: Attempt & { number: number };
        result: ProcessingResult & { duration: number };
      }) => {
        if (this.currentRunId) {
          this.stateManager.updateFileEngine(
            this.currentRunId,
            srtPath,
            engine,
            result,
            attempt,
            this.runSettings.attempts?.length,
          );
          this.stateManager.incrementCompletedEngines(this.currentRunId);
        }
      },
    );

    this.engine.on('file:completed', ({ srtPath }: { srtPath: string }) => {
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'completed', null);
        this.stateManager.incrementRunCounter(this.currentRunId, 'completed');
      }
    });

    this.engine.on('file:skipped', ({ srtPath }: { srtPath: string }) => {
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'skipped', null);
        this.stateManager.incrementRunCounter(this.currentRunId, 'skipped');
      }
    });

    this.engine.on(
      'file:no_video',
      ({ srtPath, quarantined, message }: { srtPath: string; quarantined?: boolean; message?: string }) => {
        if (this.currentRunId) {
          this.stateManager.updateFileStatus(
            this.currentRunId,
            srtPath,
            quarantined ? 'skipped' : 'error',
            null,
            null,
            message,
          );
          this.stateManager.incrementRunCounter(this.currentRunId, quarantined ? 'skipped' : 'failed');
        }
      },
    );

    this.engine.on('file:failed', ({ srtPath }: { srtPath: string }) => {
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'error', null);
        this.stateManager.incrementRunCounter(this.currentRunId, 'failed');
      }
    });
  }

  async startRun(config?: ScanConfig, settings: RunSettings = {}): Promise<string> {
    if (this.shuttingDown) throw new Error('Server shutting down');
    if (this.processingPromise) {
      console.log(`[${new Date().toISOString()}] Cannot start run: Another run is already in progress`);
      throw new Error('A run is already in progress');
    }

    console.log(`[${new Date().toISOString()}] Starting new processing run...`);
    this.runSettings = { ...settings, engines: enginesForRun(settings) };
    this.engine.reset();
    this.currentRunId = null;
    this.stopRequested = false;

    const ac = new AbortController();
    // Use events.once for cleaner listener handling with AbortSignal support
    const runStartedPromise = once(this.stateManager, 'run:started', { signal: ac.signal }).then(
      ([run]) => (run as Run).id,
    );

    // Suppress unhandled rejection when we abort this promise
    runStartedPromise.catch(() => {});

    const processPromise = this.engine.processRun(config, () => this.runSettings);

    // An all-skipped run can finish before the start event promise settles.
    const finishedRunId = processPromise.then(() => {
      if (!this.currentRunId) throw new Error('Process completed without starting a run');
      return this.currentRunId;
    });

    this.processingPromise = processPromise.finally(() => {
      this.processingPromise = null;
      this.runSettings = {};
      const run = this.stateManager.getCurrentRun();
      if (run && !this.shuttingDown) {
        console.log(
          `[${new Date().toISOString()}] Run completed - Total: ${run.total_files}, Completed: ${run.completed}, Skipped: ${run.skipped}, Failed: ${run.failed}`,
        );
        this.stateManager.completeRun(run.id);
      }
      this.currentRunId = null;
    });
    // Prevent unhandled rejection on the background promise property,
    // as the error is handled by the main startRun awaiter.
    this.processingPromise.catch(() => {});

    try {
      // Wait for run to be created or process to fail/finish
      const runId = await Promise.race([runStartedPromise, finishedRunId]);

      if (this.stopRequested) {
        console.log(`[${new Date().toISOString()}] Stop was requested during scan. Cancelling run: ${runId}`);
        this.stopRun();
        throw new Error('Run was stopped during initialization');
      }

      console.log(`[${new Date().toISOString()}] Run created with ID: ${runId}`);
      return runId;
    } finally {
      // Clean up the event listener if it hasn't fired yet
      ac.abort();
    }
  }

  skipFile(filePath: string): void {
    const fileName = filePath.split('/').pop();
    console.log(`[${new Date().toISOString()}] Skip requested for: ${fileName}`);
    this.engine.skipFile(filePath);
  }

  stopRun(): void {
    console.log(`[${new Date().toISOString()}] Stop run requested`);
    const run = this.stateManager.getCurrentRun();
    if (!run) {
      if (this.isRunning()) {
        console.log(`[${new Date().toISOString()}] No run active yet (still scanning). Queuing stop...`);
        this.stopRequested = true;
        return;
      }
      throw new Error('No run is currently in progress');
    }

    this.engine.stopAllProcessing(this.stateManager.getDatabase().getFilePaths(run.id));

    // Mark run as cancelled
    this.stateManager.cancelRun(run.id);
  }

  getActiveSettings() {
    return this.isRunning() && this.currentRunId ? { runId: this.currentRunId, settings: this.runSettings } : null;
  }

  updateActiveSettings(settings: RunSettings): void {
    const { concurrency, engines, force, attempts, mode } = this.runSettings;
    validateOutputSuffixes(engines, settings.translateTo);
    this.runSettings = {
      ...settings,
      concurrency,
      engines,
      force,
      ...(mode ? { mode } : {}),
      ...(attempts ? { attempts, fallback: true } : {}),
    };
    if (this.currentRunId) this.stateManager.getDatabase().saveRunSettings(this.currentRunId, this.runSettings);
  }

  isRunning(): boolean {
    return this.processingPromise !== null;
  }
}
