import type { RunSettings } from './runSettings';
import type { TranslationRecord } from './translationHistory';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { ENGINE_OUTPUT_LIMIT } from './helpers';

// Trim historical transcripts in SQLite before the native binding allocates JS strings.
const FILE_RESULT_COLUMNS = `
  id, run_id, file_path, video_path, status, current_engine, created_at, updated_at,
  CASE WHEN length(engines) > ${ENGINE_OUTPUT_LIMIT} AND json_valid(engines) THEN (
    SELECT json_group_object(key, json_patch(value, json_object(
      ${['message', 'stdout', 'stderr']
        .map(
          (field) => `
          '${field}', CASE WHEN length(value ->> '$.${field}') > ${ENGINE_OUTPUT_LIMIT}
            THEN '[earlier output truncated]' || char(10) || substr(value ->> '$.${field}', -${ENGINE_OUTPUT_LIMIT})
            ELSE value ->> '$.${field}'
          END`,
        )
        .join(',')}
    )))
    FROM json_each(engines)
  ) ELSE engines END AS engines
`;

const RUN_COLUMNS = `id, start_time, end_time, total_files, completed, skipped, failed,
  total_engines, completed_engines, status, json_extract(settings,'$.force') AS forced, json_extract(settings,'$.mode') AS mode, '' AS logs`;

export interface Run {
  mode?: RunSettings['mode'] | null;
  id: string;
  start_time: number;
  end_time: number | null;
  total_files: number;
  completed: number;
  skipped: number;
  failed: number;
  total_engines: number;
  completed_engines: number;
  status: 'running' | 'completed' | 'cancelled' | 'interrupted';
  logs: string;
}

export interface FileResult {
  id: number;
  run_id: string;
  file_path: string;
  video_path: string | null;
  status: 'pending' | 'processing' | 'completed' | 'skipped' | 'error';
  current_engine: string | null;
  engines: string; // JSON stringified engine results, keyed by engine name
  created_at: number;
  updated_at: number;
}

export interface EngineFailureTracking {
  id: number;
  file_path: string;
  engine: string;
  consecutive_failures: number;
  last_failure_time: number | null;
  last_success_time: number | null;
  is_skipped: boolean;
  updated_at: number;
}

export interface ProcessedFileRecord {
  file_path: string;
  engine: string;
  video_path: string | null;
  video_fingerprint: string;
  srt_fingerprint: string;
  processed_at: number;
}

export class SubsyncarrPlusDatabase {
  private db: Database.Database;

  constructor(dbPath: string) {
    const dir = path.dirname(dbPath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // ignore — will fail on db open if truly inaccessible
    }
    try {
      this.db = new Database(dbPath);
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && err.code === 'SQLITE_CANTOPEN') {
        throw new Error(
          `Cannot open database at ${dbPath} — ensure the data directory exists and is writable. ` +
            `If using Docker, check that your volume mount target exists and has correct permissions (PUID/PGID).`,
        );
      }
      throw err;
    }
    this.initSchema();
  }

  private initSchema() {
    // Optimize SQLite for low memory usage
    this.db.pragma('cache_size = -1000'); // 1MB cache (negative means KB)
    this.db.pragma('mmap_size = 0'); // Disable memory-mapping
    this.db.pragma('journal_mode = WAL'); // Better concurrency
    this.db.pragma('temp_store = MEMORY'); // Keep temp data in memory
    this.db.pragma('auto_vacuum = INCREMENTAL'); // Reclaim space gradually

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        start_time INTEGER NOT NULL,
        end_time INTEGER,
        total_files INTEGER NOT NULL,
        completed INTEGER DEFAULT 0,
        skipped INTEGER DEFAULT 0,
        failed INTEGER DEFAULT 0,
        total_engines INTEGER DEFAULT 0,
        completed_engines INTEGER DEFAULT 0,
        status TEXT NOT NULL,
        logs TEXT DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS file_results (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        video_path TEXT,
        status TEXT NOT NULL,
        current_engine TEXT,
        engines TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(run_id) REFERENCES runs(id)
      );

      CREATE INDEX IF NOT EXISTS idx_file_results_run
        ON file_results(run_id);
      CREATE INDEX IF NOT EXISTS idx_file_results_status
        ON file_results(status);
    `);

    // Migration: Add logs column if it doesn't exist
    const columns = this.db.pragma('table_info(runs)') as Array<{ name: string }>;
    if (!columns.some((col) => col.name === 'settings'))
      this.db.exec("ALTER TABLE runs ADD COLUMN settings TEXT NOT NULL DEFAULT '{}'");
    this.db.exec('CREATE TABLE IF NOT EXISTS missing_media (path TEXT PRIMARY KEY, since INTEGER NOT NULL)');
    const hasLogsColumn = columns.some((col) => col.name === 'logs');
    if (!hasLogsColumn) {
      this.db.exec(`ALTER TABLE runs ADD COLUMN logs TEXT DEFAULT ''`);
    }

    // Migration: Add total_engines and completed_engines columns if they don't exist
    const hasTotalEnginesColumn = columns.some((col) => col.name === 'total_engines');
    if (!hasTotalEnginesColumn) {
      this.db.exec(`ALTER TABLE runs ADD COLUMN total_engines INTEGER DEFAULT 0`);
    }
    const hasCompletedEnginesColumn = columns.some((col) => col.name === 'completed_engines');
    if (!hasCompletedEnginesColumn) {
      this.db.exec(`ALTER TABLE runs ADD COLUMN completed_engines INTEGER DEFAULT 0`);
    }

    // Migration: Create engine_failure_tracking table
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='engine_failure_tracking'")
      .all();
    if (tables.length === 0) {
      this.db.exec(`
        CREATE TABLE engine_failure_tracking (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_path TEXT NOT NULL,
          engine TEXT NOT NULL,
          consecutive_failures INTEGER DEFAULT 0,
          last_failure_time INTEGER,
          last_success_time INTEGER,
          is_skipped BOOLEAN DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(file_path, engine)
        );

        CREATE INDEX idx_failure_tracking_file ON engine_failure_tracking(file_path);
        CREATE INDEX idx_failure_tracking_skipped ON engine_failure_tracking(is_skipped);
      `);
    }

    // Migration: Create processed_files table for anti-loop video/srt fingerprint tracking
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS translation_history (
        path TEXT PRIMARY KEY,
        record TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_files (
        file_path TEXT NOT NULL,
        engine TEXT NOT NULL,
        video_path TEXT,
        video_fingerprint TEXT NOT NULL,
        srt_fingerprint TEXT NOT NULL DEFAULT '',
        processed_at INTEGER NOT NULL,
        PRIMARY KEY (file_path, engine)
      );

      CREATE INDEX IF NOT EXISTS idx_processed_files_path ON processed_files(file_path);
    `);

    // Ensure srt_fingerprint column exists if table existed previously without it
    const processedColumns = this.db.pragma('table_info(processed_files)') as Array<{ name: string }>;
    if (processedColumns.length > 0 && !processedColumns.some((col) => col.name === 'srt_fingerprint')) {
      this.db.exec(`ALTER TABLE processed_files ADD COLUMN srt_fingerprint TEXT NOT NULL DEFAULT ''`);
    }
  }

  // Run methods
  getRunSettings(id: string): unknown {
    const json = this.db.prepare('SELECT settings FROM runs WHERE id=?').pluck().get(id);
    if (typeof json !== 'string') throw new Error('Run not found');
    return JSON.parse(json);
  }

  saveRunSettings(id: string, settings: RunSettings) {
    this.db.prepare('UPDATE runs SET settings=? WHERE id=?').run(JSON.stringify(settings), id);
  }

  retryPaths(id: string, resume: boolean): string[] {
    return this.db
      .prepare(
        `SELECT file_path FROM file_results WHERE run_id=? AND status IN (${resume ? "'pending','processing'" : "'error'"}) ORDER BY id`,
      )
      .pluck()
      .all(id) as string[];
  }

  async pruneMissingMedia(days: number, now = Date.now()) {
    if (!Number.isFinite(days) || days < 1) return 0;
    const cutoff = now - days * 86400000;
    const page = this.db
      .prepare(
        `SELECT file_path AS path FROM processed_files WHERE file_path>?
      UNION SELECT file_path FROM engine_failure_tracking WHERE file_path>?
      UNION SELECT path FROM translation_history WHERE path>? ORDER BY path LIMIT 128`,
      )
      .pluck();
    const forget = this.db.prepare('DELETE FROM missing_media WHERE path=?');
    const mark = this.db.prepare('INSERT OR IGNORE INTO missing_media(path,since) VALUES (?,?)');
    const expired = this.db.prepare('SELECT 1 FROM missing_media WHERE path=? AND since<=?');
    const remove = this.db.transaction((file: string) => {
      this.db.prepare('DELETE FROM processed_files WHERE file_path=?').run(file);
      this.db.prepare('DELETE FROM engine_failure_tracking WHERE file_path=?').run(file);
      this.db.prepare('DELETE FROM translation_history WHERE path=?').run(file);
      forget.run(file);
    });
    let cursor = '',
      removed = 0;
    for (;;) {
      const paths = page.all(cursor, cursor, cursor) as string[];
      if (!paths.length) return removed;
      for (const file of paths) {
        cursor = file;
        try {
          await fs.promises.lstat(file);
          forget.run(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
          // Require a readable parent and two missing observations across the retention period.
          try {
            await fs.promises.access(path.dirname(file), fs.constants.R_OK | fs.constants.X_OK);
          } catch {
            continue;
          }
          mark.run(file, now);
          if (expired.get(file, cutoff) && !fs.existsSync(file)) {
            remove(file);
            removed++;
          }
        }
      }
    }
  }

  createRun(id: string, totalFiles: number): void {
    const stmt = this.db.prepare(`
      INSERT INTO runs (id, start_time, total_files, status)
      VALUES (?, ?, ?, 'running')
    `);
    stmt.run(id, Date.now(), totalFiles);
  }

  updateRun(id: string, updates: Partial<Run>): void {
    const fields = Object.keys(updates)
      .map((k) => `${k} = ?`)
      .join(', ');
    const values = Object.values(updates);
    this.db.prepare(`UPDATE runs SET ${fields} WHERE id = ?`).run(...values, id);
  }

  getRun(id: string): Run | null {
    const result = this.db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`).get(id);
    return result ? (result as Run) : null;
  }

  getRunHistory(limit: number = 50): Run[] {
    return this.db
      .prepare(
        `
      SELECT ${RUN_COLUMNS} FROM runs
      ORDER BY start_time DESC
      LIMIT ?
    `,
      )
      .all(limit) as Run[];
  }

  /**
   * Delete old runs and their associated file results
   */
  deleteOldRuns(olderThanDays: number): number {
    const cutoffTime = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;

    // Use transaction for atomicity
    const deleteFiles = this.db.prepare(
      "DELETE FROM file_results WHERE run_id IN (SELECT id FROM runs WHERE start_time < ? AND status != 'running')",
    );
    const deleteRuns = this.db.prepare("DELETE FROM runs WHERE start_time < ? AND status != 'running'");

    const transaction = this.db.transaction(() => {
      deleteFiles.run(cutoffTime);
      const result = deleteRuns.run(cutoffTime);
      return result.changes;
    });

    return transaction();
  }

  /**
   * Trim logs for runs older than specified days, keeping only summary
   */
  trimOldLogs(olderThanDays: number, maxLogLength: number = 1000): number {
    const cutoffTime = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;

    const stmt = this.db.prepare(`
      UPDATE runs
      SET logs = SUBSTR(logs, 1, ?) || '\n... (log trimmed to save space)'
      WHERE start_time < ? AND LENGTH(logs) > ?
    `);

    const result = stmt.run(maxLogLength, cutoffTime, maxLogLength);
    return result.changes;
  }

  /**
   * Vacuum database to reclaim space after deletions
   */
  vacuum(): void {
    this.db.pragma('incremental_vacuum');
  }

  /**
   * Get database file size statistics
   */
  getDatabaseStats(): { sizeBytes: number; pageCount: number; pageSize: number } {
    const pageCount = this.db.pragma('page_count', { simple: true }) as number;
    const pageSize = this.db.pragma('page_size', { simple: true }) as number;

    return {
      pageCount,
      pageSize,
      sizeBytes: pageCount * pageSize,
    };
  }

  // File methods
  createFileResult(runId: string, filePath: string, videoPath: string | null): void {
    const stmt = this.db.prepare(`
      INSERT INTO file_results
        (run_id, file_path, video_path, status, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?)
    `);
    const now = Date.now();
    stmt.run(runId, filePath, videoPath, now, now);
  }

  createSkippedFileResults(runId: string, filePaths: string[]): void {
    if (filePaths.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO file_results
        (run_id, file_path, video_path, status, engines, created_at, updated_at)
      VALUES (?, ?, NULL, 'skipped', ?, ?, ?)
    `);
    const now = Date.now();
    const enginesPayload = JSON.stringify({
      all: { success: true, skipped: true, message: 'Already synced on disk' },
    });
    const insertMany = this.db.transaction((paths: string[]) => {
      for (const p of paths) {
        stmt.run(runId, p, enginesPayload, now, now);
      }
    });
    insertMany(filePaths);
  }

  updateFileResult(runId: string, filePath: string, updates: Partial<FileResult>): void {
    const updatesWithTimestamp = { ...updates, updated_at: Date.now() };
    const fields = Object.keys(updatesWithTimestamp)
      .map((k) => `${k} = ?`)
      .join(', ');
    const values = Object.values(updatesWithTimestamp);
    this.db
      .prepare(
        `
      UPDATE file_results
      SET ${fields}
      WHERE run_id = ? AND file_path = ?
    `,
      )
      .run(...values, runId, filePath);
  }

  getFileResult(runId: string, filePath: string): FileResult | undefined {
    return this.db
      .prepare(`SELECT ${FILE_RESULT_COLUMNS} FROM file_results WHERE run_id = ? AND file_path = ?`)
      .get(runId, filePath) as FileResult | undefined;
  }

  getFilePaths(runId: string): string[] {
    return this.db.prepare('SELECT file_path FROM file_results WHERE run_id = ?').pluck().all(runId) as string[];
  }

  getFileResults(runId: string, limit = -1, offset = 0): FileResult[] {
    return this.db
      .prepare(
        `
      SELECT ${FILE_RESULT_COLUMNS} FROM file_results
      WHERE run_id = ?
      ORDER BY id ASC
      LIMIT ? OFFSET ?
    `,
      )
      .all(runId, limit, offset) as FileResult[];
  }

  // Engine failure tracking methods
  getEngineFailureTracking(filePath: string, engine: string): EngineFailureTracking | null {
    return this.db
      .prepare(
        `SELECT * FROM engine_failure_tracking
         WHERE file_path = ? AND engine = ?`,
      )
      .get(filePath, engine) as EngineFailureTracking | null;
  }

  getAllSkippedEngines(filePath: string): string[] {
    const results = this.db
      .prepare(
        `SELECT engine FROM engine_failure_tracking
         WHERE file_path = ? AND is_skipped = 1`,
      )
      .all(filePath) as Array<{ engine: string }>;
    return results.map((r) => r.engine);
  }

  recordEngineFailure(filePath: string, engine: string): void {
    const existing = this.getEngineFailureTracking(filePath, engine);
    const now = Date.now();

    if (existing) {
      const newFailureCount = existing.consecutive_failures + 1;
      const isSkipped = newFailureCount >= 3;

      this.db
        .prepare(
          `
        UPDATE engine_failure_tracking
        SET consecutive_failures = ?,
            last_failure_time = ?,
            is_skipped = ?,
            updated_at = ?
        WHERE file_path = ? AND engine = ?
      `,
        )
        .run(newFailureCount, now, isSkipped ? 1 : 0, now, filePath, engine);
    } else {
      this.db
        .prepare(
          `
        INSERT INTO engine_failure_tracking
          (file_path, engine, consecutive_failures, last_failure_time,
           is_skipped, created_at, updated_at)
        VALUES (?, ?, 1, ?, 0, ?, ?)
      `,
        )
        .run(filePath, engine, now, now, now);
    }
  }

  recordEngineSuccess(filePath: string, engine: string): void {
    const existing = this.getEngineFailureTracking(filePath, engine);
    const now = Date.now();

    if (existing) {
      this.db
        .prepare(
          `
        UPDATE engine_failure_tracking
        SET consecutive_failures = 0,
            last_success_time = ?,
            is_skipped = 0,
            updated_at = ?
        WHERE file_path = ? AND engine = ?
      `,
        )
        .run(now, now, filePath, engine);
    } else {
      this.db
        .prepare(
          `
        INSERT INTO engine_failure_tracking
          (file_path, engine, consecutive_failures, last_success_time,
           is_skipped, created_at, updated_at)
        VALUES (?, ?, 0, ?, 0, ?, ?)
      `,
        )
        .run(filePath, engine, now, now, now);
    }
  }

  resetEngineSkipStatus(filePath: string, engine?: string): void {
    const now = Date.now();

    if (engine) {
      // Reset specific engine for specific file
      this.db
        .prepare(
          `
        UPDATE engine_failure_tracking
        SET consecutive_failures = 0,
            is_skipped = 0,
            updated_at = ?
        WHERE file_path = ? AND engine = ?
      `,
        )
        .run(now, filePath, engine);
    } else {
      // Reset all engines for specific file
      this.db
        .prepare(
          `
        UPDATE engine_failure_tracking
        SET consecutive_failures = 0,
            is_skipped = 0,
            updated_at = ?
        WHERE file_path = ?
      `,
        )
        .run(now, filePath);
    }
  }

  getFailureTrackingStats(): {
    totalSkipped: number;
    skippedByEngine: Record<string, number>;
  } {
    const totalSkipped = this.db
      .prepare('SELECT COUNT(DISTINCT file_path) as count FROM engine_failure_tracking WHERE is_skipped = 1')
      .get() as { count: number };

    const byEngine = this.db
      .prepare('SELECT engine, COUNT(*) as count FROM engine_failure_tracking WHERE is_skipped = 1 GROUP BY engine')
      .all() as Array<{ engine: string; count: number }>;

    const skippedByEngine: Record<string, number> = {};
    byEngine.forEach((row) => {
      skippedByEngine[row.engine] = row.count;
    });

    return { totalSkipped: totalSkipped.count, skippedByEngine };
  }

  getTranslation(path: string): TranslationRecord | undefined {
    const row = this.db.prepare('SELECT record FROM translation_history WHERE path = ?').get(path) as
      { record: string } | undefined;
    return row && JSON.parse(row.record);
  }

  saveTranslation(path: string, record: TranslationRecord): void {
    this.db
      .prepare('INSERT OR REPLACE INTO translation_history (path, record) VALUES (?, ?)')
      .run(path, JSON.stringify(record));
  }

  // Processed files tracking methods
  getProcessedRecord(filePath: string, engine: string): ProcessedFileRecord | null {
    const result = this.db
      .prepare('SELECT * FROM processed_files WHERE file_path = ? AND engine = ?')
      .get(filePath, engine);
    return result ? (result as ProcessedFileRecord) : null;
  }

  recordProcessed(
    filePath: string,
    engine: string,
    videoPath: string | null,
    videoFingerprint: string,
    srtFingerprint: string,
  ): void {
    this.db
      .prepare(
        `
      INSERT INTO processed_files (file_path, engine, video_path, video_fingerprint, srt_fingerprint, processed_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_path, engine) DO UPDATE SET
        video_path = excluded.video_path,
        video_fingerprint = excluded.video_fingerprint,
        srt_fingerprint = excluded.srt_fingerprint,
        processed_at = excluded.processed_at
    `,
      )
      .run(filePath, engine, videoPath, videoFingerprint, srtFingerprint, Date.now());
  }

  close() {
    this.db.close();
  }
}
