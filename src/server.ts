import { resourceUsage } from './resources';
import {
  ATTEMPT_FIELDS,
  defaultVoskModel,
  voskModels,
  defaultWhisperModel,
  whisperModels,
  MAX_ATTEMPTS,
  parseRunSettings,
  RUN_FIELDS,
  TRANSLATION_LANGUAGES,
  translationProviders,
} from './runSettings';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import { timingSafeEqual } from 'crypto';
import { ProcessingCoordinator } from './coordinator';
import { StateManager } from './stateManager';
import { sourceSubtitleFilter } from './findAllSrtFiles';
import { basename, join, resolve as resolvePath } from 'path';
import * as fs from 'fs';
import { DEFAULT_ENGINES, getEnabledEngines, getScanConfig, validateOutputSuffixes } from './config';
import cronstrue from 'cronstrue';
import parseExpression from 'cron-parser';

const FILE_PAGE_SIZE = 50;

async function browseEntryTime(path: string): Promise<number | null> {
  try {
    const stats = await fs.promises.lstat(path);
    return Math.max(stats.birthtimeMs, stats.ctimeMs) || stats.mtimeMs;
  } catch {
    return null;
  }
}

function selectedPaths(paths: string[], engines?: string[], filesOnly = false) {
  const defaults = getScanConfig();
  const roots = defaults.includePaths.filter((root) => fs.existsSync(root)).map((root) => fs.realpathSync(root));
  const isSource = sourceSubtitleFilter(engines);
  const includePaths = [...new Set<string>(paths.map((path) => resolvePath(path)))];
  for (const path of includePaths) {
    const real = fs.realpathSync(path);
    const withinRoot = roots.some((root) => real === root || real.startsWith(root.endsWith('/') ? root : root + '/'));
    const excluded = defaults.excludePaths.some((exclude) => path.startsWith(exclude) || real.startsWith(exclude));
    if (!withinRoot || excluded)
      throw new Error('Select a path within the configured scan roots and outside excluded folders');
    const info = fs.lstatSync(path);
    if (/(^|\/)\.subsync-(?:orphan-)?[a-z0-9]{6}(\/|$)/i.test(real))
      throw new Error('Cannot scan staging or quarantine folders');
    if ((filesOnly || !fs.statSync(real).isDirectory()) && !(info.isFile() && isSource(basename(path)))) {
      throw new Error('Select a folder or a source SRT file');
    }
  }
  return { includePaths, excludePaths: defaults.excludePaths };
}

export class SubsyncarrPlusServer {
  async retryRun(id: string, resume: boolean) {
    const db = this.stateManager.getDatabase();
    const run = db.getRun(id);
    if (!run || run.status === 'running' || (resume && run.status !== 'interrupted'))
      throw new Error('Run is not eligible');
    const settings = parseRunSettings(db.getRunSettings(id));
    const paths = db.retryPaths(id, resume).filter((file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile());
    if (!paths.length) throw new Error('No matching files remain on disk');
    const config = selectedPaths(paths, settings.engines, true);
    return this.coordinator.startRun(config, { ...settings, retry: !resume || settings.retry });
  }

  private app = express();
  private httpServer = createServer(this.app);
  private wss = new WebSocketServer({ noServer: true, path: '/ws' });
  private credentials = process.env.DASHBOARD_AUTH;
  private clients: Set<WebSocket> = new Set();

  constructor(
    private coordinator: ProcessingCoordinator,
    private stateManager: StateManager,
  ) {
    if (this.credentials && !/^[^:]+:.+$/.test(this.credentials)) {
      throw new Error('DASHBOARD_AUTH must contain a username and password separated by a colon');
    }
    this.setupMiddleware();
    this.setupRoutes();
    this.setupWebSocket();
  }

  private isAuthorized(authorization?: string): boolean {
    if (!this.credentials) return true;
    const match = authorization?.match(/^Basic ([A-Za-z0-9+/=]+)$/i);
    if (!match) return false;
    const actual = Buffer.from(match[1], 'base64');
    const expected = Buffer.from(this.credentials);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private setupMiddleware() {
    this.app.use((req, res, next) => {
      if (this.isAuthorized(req.headers.authorization)) return next();
      return res.set('WWW-Authenticate', 'Basic realm="SubSyncArr-Ng"').sendStatus(401);
    });
    this.app.use(express.json());
    this.app.use(express.static(join(__dirname, '../public')));
  }

  private setupRoutes() {
    // Get configuration status
    this.app.get('/api/config', (req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/config`);
      const config = getScanConfig();
      const isDefaultPath = config.includePaths.length === 1 && config.includePaths[0] === '/scan_dir';

      // Get cron schedule info
      const cronSchedule = process.env.CRON_SCHEDULE || '0 0 * * *';
      let scheduleDescription = '';
      let nextRun = null;

      if (cronSchedule !== 'disabled') {
        try {
          scheduleDescription = cronstrue.toString(cronSchedule);
          const interval = parseExpression.parse(cronSchedule);
          nextRun = interval.next().toDate().getTime();
        } catch (error) {
          console.error('Error parsing cron schedule:', error);
          scheduleDescription = cronSchedule;
        }
      }

      res.json({
        paths: config.includePaths,
        excludePaths: config.excludePaths,
        engines: getEnabledEngines(),
        isConfigured: !isDefaultPath,
        schedule: {
          enabled: cronSchedule !== 'disabled',
          cron: cronSchedule,
          description: scheduleDescription,
          nextRun: nextRun,
        },
      });
    });

    // Browse directories within the configured SCAN_PATHS.
    // No `path` query → returns the configured roots as virtual top-level entries.
    // Otherwise enumerates immediate subdirectories of `path`, but only if `path`
    // resolves inside one of the configured roots.
    this.app.get('/api/browse', async (req, res) => {
      const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
      console.log(`[${new Date().toISOString()}] GET /api/browse${requestedPath ? ` path=${requestedPath}` : ''}`);

      const roots = getScanConfig().includePaths;
      const includeTimes = req.query.timestamps === '1';

      if (!requestedPath) {
        const entries = roots.map((p) => ({ name: p, path: p, isRoot: true }));
        if (!includeTimes) return res.json({ path: null, entries });
        const timedEntries = await Promise.all(
          entries.map(async (entry) => ({ ...entry, addedAt: await browseEntryTime(entry.path) })),
        );
        return res.json({ path: null, entries: timedEntries });
      }

      // Normalize the requested path lexically (strip trailing slash, resolve `.`/`..`)
      // without following symlinks — this is what we return so paths shown to the user
      // match what they clicked. We separately follow symlinks for the security check.
      const normalizedRequest = resolvePath(requestedPath);

      let resolvedPath: string;
      try {
        resolvedPath = await fs.promises.realpath(normalizedRequest);
      } catch (err: unknown) {
        const code = (err as { code?: string }).code;
        if (code === 'ENOENT') return res.status(404).json({ error: 'path does not exist' });
        if (code === 'EACCES') return res.status(403).json({ error: 'permission denied' });
        return res.status(500).json({ error: (err as Error).message });
      }

      const resolvedRoots = await Promise.all(
        roots.map((root) => fs.promises.realpath(resolvePath(root)).catch(() => null)),
      );
      const isAllowed = resolvedRoots.some(
        (root) => root !== null && (resolvedPath === root || resolvedPath.startsWith(root + '/')),
      );
      if (!isAllowed) {
        return res.status(403).json({ error: 'path outside SCAN_PATHS' });
      }

      try {
        const isSource = sourceSubtitleFilter();
        const entries = (await fs.promises.readdir(resolvedPath, { withFileTypes: true }))
          .filter((d) => !d.name.startsWith('.') && (d.isDirectory() || d.isFile()))
          .map((d) => ({
            name: d.name,
            path: join(normalizedRequest, d.name),
            isDir: d.isDirectory(),
            selectable: d.isDirectory() || isSource(d.name),
          }))
          .sort((a, b) => {
            if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
            return a.name.localeCompare(b.name);
          });
        if (!includeTimes) return res.json({ path: normalizedRequest, entries });
        const timedEntries = [];
        for (let i = 0; i < entries.length; i += 32) {
          const batch = await Promise.all(
            entries.slice(i, i + 32).map(async (entry) => ({
              ...entry,
              addedAt: await browseEntryTime(join(resolvedPath, entry.name)),
            })),
          );
          timedEntries.push(...batch);
        }
        return res.json({ path: normalizedRequest, entries: timedEntries });
      } catch (err: unknown) {
        const code = (err as { code?: string }).code;
        if (code === 'EACCES') return res.status(403).json({ error: 'permission denied' });
        return res.status(500).json({ error: (err as Error).message });
      }
    });

    this.app.get('/api/resources', async (_req, res) => {
      res.json({ ...(await resourceUsage()), ...this.coordinator.engine.metrics() });
    });

    // Get current status
    this.app.get('/api/status', (req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/status`);
      const currentRun = this.stateManager.getCurrentRun();
      res.json({
        currentRun,
        files: currentRun ? this.stateManager.getFileResults(currentRun.id, FILE_PAGE_SIZE) : [],
        isRunning: this.coordinator.isRunning(),
      });
    });

    // Get run history
    this.app.get('/api/history', (req, res) => {
      const limit = Math.max(1, Math.min(100, parseInt(req.query.limit as string, 10) || 50));
      console.log(`[${new Date().toISOString()}] GET /api/history (limit: ${limit})`);
      res.json(this.stateManager.getRunHistory(limit));
    });

    // Get specific run details
    this.app.get('/api/runs/:id', (req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/runs/${req.params.id}`);
      const offset = Number(req.query.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: 'Invalid offset' });
      const run = this.stateManager.getDatabase().getRun(req.params.id);
      if (!run) return res.status(404).json({ error: 'Run not found' });

      const files = this.stateManager.getFileResults(run.id, FILE_PAGE_SIZE, offset);
      res.json({ run, files, nextOffset: files.length === FILE_PAGE_SIZE ? offset + files.length : null });
    });

    this.app.get('/api/runs/:id/report', (req, res) => {
      const db = this.stateManager.getDatabase();
      const run = db.getRun(req.params.id);
      if (!run) return res.status(404).json({ error: 'Run not found' });
      res.attachment(`subtitles-${run.id}.json`).type('application/json');
      const fields = [
        'path',
        'status',
        'results',
        'success',
        'message',
        'diagnostics',
        'attempts',
        'engine',
        'number',
        'skipped',
        'duration',
        'repairs',
        'warnings',
        'kind',
        'count',
        'cues',
        'language',
        'tagged',
        'encoding',
        'confidence',
        'points',
        'correlation',
        'offsetMs',
        'delayMs',
        'delaySource',
        'residualBeforeMs',
        'residualAfterMs',
        'onsetMatches',
        'driftMs',
        'maxShiftMs',
      ];
      res.write('{"runId":' + JSON.stringify(run.id) + ',"mode":' + JSON.stringify(run.mode ?? 'sync') + ',"files":[');
      let offset = 0;
      const sendPage = () => {
        while (!res.destroyed) {
          const files = db.getFileResults(run.id, FILE_PAGE_SIZE, offset);
          const page = files
            .map((file) => {
              const results = Object.entries(JSON.parse(file.engines)).map(([engine, value]) => ({
                engine,
                ...(value as object),
              }));
              return JSON.stringify({ path: file.file_path, status: file.status, results }, fields);
            })
            .join(',');
          if (!page) return res.end(']}');
          const ready = res.write((offset ? ',' : '') + page);
          offset += files.length;
          if (!ready) return res.once('drain', sendPage);
        }
      };
      sendPage();
    });

    // Get logs for a specific run
    this.app.get('/api/runs/:id/logs', (req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/runs/${req.params.id}/logs`);
      const requestedId = req.params.id;

      // Check if run exists (current or historical)
      const run = this.stateManager.getDatabase().getRun(requestedId);

      if (!run) {
        return res.status(404).json({ error: 'Run not found' });
      }

      // Read logs from file
      const logs = this.stateManager.getRunLogs(requestedId);
      res.json({ logs });
    });

    this.app.get('/api/run/settings', (_req, res) => {
      res.json({
        fields: RUN_FIELDS,
        voskModels,
        defaultVoskModel: defaultVoskModel(),
        whisperModels,
        defaultWhisperModel: defaultWhisperModel(),
        attemptFields: ATTEMPT_FIELDS,
        maxAttempts: MAX_ATTEMPTS,
        translationLanguages: TRANSLATION_LANGUAGES,
        translationProviders: translationProviders(),
        engines: DEFAULT_ENGINES,
        defaultEngines: getEnabledEngines(),
        active: this.coordinator.getActiveSettings(),
        isRunning: this.coordinator.isRunning(),
      });
    });

    this.app.put('/api/run/:id/settings', (req, res) => {
      if (this.coordinator.getActiveSettings()?.runId !== req.params.id) {
        return res.status(409).json({ error: 'This run is no longer active' });
      }
      try {
        const settings = parseRunSettings(req.body);
        if (
          settings.mode ||
          settings.attempts ||
          settings.engines !== undefined ||
          settings.concurrency !== undefined ||
          settings.force !== undefined
        ) {
          return res
            .status(400)
            .json({ error: 'Run mode, retry sequence, engines, force mode and concurrency are locked after launch' });
        }
        this.coordinator.updateActiveSettings(settings);
        return res.json({ success: true });
      } catch (error) {
        return res.status(400).json({ error: (error as Error).message });
      }
    });

    this.app.post('/api/runs/:id/:action', async (req, res) => {
      if (!['retry', 'resume'].includes(req.params.action)) return res.sendStatus(404);
      if (this.coordinator.isRunning()) return res.status(409).json({ error: 'A run is already in progress' });
      try {
        return res.json({ runId: await this.retryRun(req.params.id, req.params.action === 'resume') });
      } catch (error) {
        return res.status(400).json({ error: (error as Error).message });
      }
    });

    this.app.post(['/api/run/start', '/api/run/preview'], async (req, res) => {
      if (this.coordinator.isRunning()) {
        return res.status(409).json({ error: 'A run is already in progress' });
      }

      let settings;
      let config;
      try {
        const { paths, settings: requestedSettings } = req.body ?? {};
        settings = parseRunSettings(requestedSettings);
        validateOutputSuffixes(settings.engines, settings.translateTo);
        if (paths != null) {
          if (!Array.isArray(paths) || !paths.length || paths.some((path) => typeof path !== 'string')) {
            return res.status(400).json({ error: 'Select at least one folder or SRT file' });
          }
          config = selectedPaths(paths, settings.engines);
        }
      } catch (error) {
        return res.status(400).json({ error: (error as Error).message });
      }

      try {
        if (req.path.endsWith('/preview'))
          return res.json({ rows: await this.coordinator.engine.preview(config, settings) });
        return res.json({ runId: await this.coordinator.startRun(config, settings) });
      } catch (error) {
        return res.status(500).json({ error: (error as Error).message });
      }
    });

    // Stop current run
    this.app.post('/api/run/stop', (_req, res) => {
      console.log(`[${new Date().toISOString()}] POST /api/run/stop`);
      try {
        this.coordinator.stopRun();
        res.json({ success: true });
      } catch (error) {
        console.log(
          `[${new Date().toISOString()}] Error stopping run: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
        res.status(500).json({
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    });

    // Skip a file
    this.app.post('/api/file/skip', (req, res) => {
      const { filePath } = req.body;

      if (!filePath) {
        console.log(`[${new Date().toISOString()}] POST /api/file/skip - Missing filePath`);
        return res.status(400).json({ error: 'filePath required' });
      }

      console.log(`[${new Date().toISOString()}] POST /api/file/skip - ${filePath.split('/').pop()}`);
      this.coordinator.skipFile(filePath);
      res.json({ success: true });
    });

    // Clear completed files
    this.app.post('/api/files/clear', (req, res) => {
      console.log(`[${new Date().toISOString()}] POST /api/files/clear`);

      // Broadcast updated state to all clients
      const currentRun = this.stateManager.getCurrentRun();
      this.broadcast({
        type: 'files:cleared',
        data: { currentRun },
      });

      res.json({ success: true });
    });

    // Get skip status statistics
    this.app.get('/api/skip-status', (_req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/skip-status`);
      const stats = this.stateManager.getFailureStats();
      res.json(stats);
    });

    // Get skip status for specific file
    this.app.get('/api/skip-status/*filePath', (req, res) => {
      const filePath = req.params.filePath.join('/');
      console.log(`[${new Date().toISOString()}] GET /api/skip-status/${filePath.split('/').pop()}`);

      const skippedEngines = this.stateManager.getSkippedEngines(filePath);
      res.json({ filePath, skippedEngines });
    });

    // Reset skip status for a file
    this.app.post('/api/skip-status/reset', (req, res) => {
      const { filePath, engine } = req.body;

      if (!filePath) {
        return res.status(400).json({ error: 'filePath required' });
      }

      console.log(
        `[${new Date().toISOString()}] POST /api/skip-status/reset - ${filePath.split('/').pop()}${engine ? ` (${engine})` : ' (all engines)'}`,
      );

      this.stateManager.resetSkipStatus(filePath, engine);
      res.json({ success: true });
    });

    // Get logs for a specific file
    this.app.get('/api/file-logs', (req, res) => {
      const filePath = req.query.path as string;
      if (!filePath) {
        return res.status(400).json({ error: 'path parameter required' });
      }
      const logs = this.coordinator.engine.getFileLogs(filePath);
      res.json({ filePath, logs });
    });
  }

  private setupWebSocket() {
    this.httpServer.on('upgrade', (request, socket, head) => {
      if (!this.isAuthorized(request.headers.authorization)) {
        socket.end(
          'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="SubSyncArr-Ng"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => this.wss.emit('connection', ws, request));
    });
    this.wss.on('connection', (ws) => {
      console.log(`[${new Date().toISOString()}] WebSocket client connected (total: ${this.clients.size + 1})`);
      this.clients.add(ws);

      // Send initial state
      const currentRun = this.stateManager.getCurrentRun();
      ws.send(
        JSON.stringify({
          type: 'state',
          data: {
            currentRun,
            isRunning: this.coordinator.isRunning(),
          },
        }),
      );

      ws.on('close', () => {
        this.clients.delete(ws);
        console.log(`[${new Date().toISOString()}] WebSocket client disconnected (total: ${this.clients.size})`);
      });
    });

    // Broadcast state changes to all clients
    this.stateManager.on('run:started', (run) => {
      console.log(`[${new Date().toISOString()}] Broadcasting run:started to ${this.clients.size} clients`);
      this.broadcast({ type: 'run:started', data: run });
    });

    this.stateManager.on('run:completed', (run) => {
      console.log(`[${new Date().toISOString()}] Broadcasting run:completed to ${this.clients.size} clients`);
      this.broadcast({ type: 'run:completed', data: run });
    });

    this.stateManager.on('run:cancelled', (run) => {
      console.log(`[${new Date().toISOString()}] Broadcasting run:cancelled to ${this.clients.size} clients`);
      this.broadcast({ type: 'run:cancelled', data: run });
    });

    this.stateManager.on('file:updated', ({ file, run }) => {
      this.broadcast({ type: 'file:updated', data: { file, run } });
    });

    this.coordinator.engine.on('file:log', ({ srtPath, log }: { srtPath: string; log: string }) => {
      this.broadcast({ type: 'file:log', data: { srtPath, log } });
    });
  }

  private broadcast(message: unknown) {
    const data = JSON.stringify(message);
    this.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        if (client.bufferedAmount > 1024 * 1024) client.terminate();
        else client.send(data);
      }
    });
  }

  start(port: number = 3000, host: string = '127.0.0.1') {
    this.httpServer.listen(port, host, () => {
      console.log(`[${new Date().toISOString()}] SubSyncArr-Ng UI available at http://${host}:${port}`);
    });
  }

  close() {
    this.httpServer.close();
    this.wss.close();
  }
}
