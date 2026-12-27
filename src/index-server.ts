import { ProcessingEngine } from './processingEngine';
import { StateManager } from './stateManager';
import { ProcessingCoordinator } from './coordinator';
import { SubsyncarrPlusServer } from './server';
import { schedule } from 'node-cron';
import { getRetentionConfig } from './config';

async function main() {
  const dbPath = process.env.DB_PATH || '/app/data/subsyncarr-plus.db';
  const port = parseInt(process.env.WEB_PORT || '3000', 10);
  const host = process.env.WEB_HOST || '127.0.0.1';

  console.log(`[${new Date().toISOString()}] Initializing SubSyncArr-Ng Server...`);

  const stateManager = new StateManager(dbPath);
  const engine = new ProcessingEngine();
  const coordinator = new ProcessingCoordinator(engine, stateManager);
  const server = new SubsyncarrPlusServer(coordinator, stateManager);

  // Start HTTP server
  server.start(port, host);

  if (stateManager.interruptedId && process.env.RESUME_INTERRUPTED === 'true') {
    await server.retryRun(stateManager.interruptedId, true).catch((error) => console.error('Resume failed', error));
  }

  // Setup cron scheduler for automatic runs
  const cronSchedule = process.env.CRON_SCHEDULE || '0 0 * * *';

  if (cronSchedule !== 'disabled') {
    schedule(cronSchedule, async () => {
      console.log(`[${new Date().toISOString()}] Starting scheduled run (${cronSchedule})`);
      try {
        await coordinator.startRun();
      } catch (error) {
        console.error(`[${new Date().toISOString()}] Scheduled run failed:`, error);
      }
    });

    console.log(`[${new Date().toISOString()}] Scheduled runs: ${cronSchedule}`);
  } else {
    console.log(`[${new Date().toISOString()}] Automatic scheduling disabled`);
  }

  // Setup periodic database cleanup
  const retentionConfig = getRetentionConfig();
  const cleanupIntervalMs = retentionConfig.cleanupIntervalHours * 60 * 60 * 1000;

  let cleaning = false;
  async function cleanup() {
    if (cleaning || coordinator.isRunning()) return;
    cleaning = true;
    try {
      const db = stateManager.getDatabase();
      const { keepRunsDays, trimLogsDays, maxLogSizeBytes } = retentionConfig;
      db.trimOldLogs(trimLogsDays, maxLogSizeBytes);
      stateManager.getLogFileManager().deleteOldLogs(keepRunsDays);
      if (db.deleteOldRuns(keepRunsDays) > 0) db.vacuum();
      const removed = await db.pruneMissingMedia(keepRunsDays);
      console.log(`Removed stale tracking for ${removed} missing paths`);
    } catch (error) {
      console.error('Cleanup failed', error);
    } finally {
      cleaning = false;
    }
  }
  setInterval(cleanup, cleanupIntervalMs);
  setTimeout(cleanup, 5000);

  // Log memory usage periodically
  setInterval(
    () => {
      const usage = process.memoryUsage();
      console.log(
        `[${new Date().toISOString()}] Memory: RSS=${(usage.rss / 1024 / 1024).toFixed(1)}MB, Heap=${(usage.heapUsed / 1024 / 1024).toFixed(1)}MB/${(usage.heapTotal / 1024 / 1024).toFixed(1)}MB`,
      );
    },
    5 * 60 * 1000,
  ); // Every 5 minutes

  // Graceful shutdown
  process.once('SIGTERM', async () => {
    console.log(`[${new Date().toISOString()}] SIGTERM received, shutting down gracefully...`);
    server.close();
    await coordinator.shutdown().catch(console.error);
    stateManager.close();
    process.exit(0);
  });
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
