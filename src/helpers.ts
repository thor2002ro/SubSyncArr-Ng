import { runSetting } from './runSettings';
import { spawn } from 'child_process';
import { basename, dirname, join } from 'path';
import { statSync } from 'fs';

export function isNonEmptyFile(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function buildOutputPath(srtPath: string, suffix: string): string {
  const directory = dirname(srtPath);
  let srtBaseName = basename(srtPath, '.srt');
  if (srtBaseName.endsWith(`.${suffix}`)) {
    srtBaseName = srtBaseName.slice(0, -(suffix.length + 1));
  }
  return join(directory, `${srtBaseName}.${suffix}.srt`);
}

export interface ProcessingResult {
  success: boolean;
  message: string;
  stdout?: string;
  stderr?: string;
  skipped?: boolean;
  translation?: { success: boolean; message: string; skipped?: boolean };
}

export function getTimeoutMs(): number {
  // Support both SYNC_TIMEOUT (seconds) and SYNC_ENGINE_TIMEOUT_MS (milliseconds)
  const override = runSetting('timeout');
  if (typeof override === 'number') return override * 1000;
  const seconds = process.env.SYNC_TIMEOUT;
  if (seconds) {
    const val = parseInt(seconds, 10);
    if (!isNaN(val) && val > 0) return val * 1000;
  }
  const ms = process.env.SYNC_ENGINE_TIMEOUT_MS;
  if (ms) {
    const val = parseInt(ms, 10);
    if (!isNaN(val) && val > 0) return val;
  }
  return 1800000; // 30 minutes default
}

export const ENGINE_OUTPUT_LIMIT = 16 * 1024;

function appendOutputTail(output: string, chunk: string): string {
  const combined = output + chunk;
  return combined.length > ENGINE_OUTPUT_LIMIT
    ? '[earlier output truncated]\n' + combined.slice(-ENGINE_OUTPUT_LIMIT)
    : combined;
}

export function execPromise(
  command: string,
  timeoutMs?: number,
  onLog?: (chunk: string) => void,
  args?: string[],
  onReady?: () => void,
): Promise<{ stdout: string; stderr: string }> {
  const timeout = timeoutMs ?? getTimeoutMs();
  return new Promise((resolve, reject) => {
    // Argument arrays bypass the shell so media paths remain literal.
    const processGroup = process.platform !== 'win32';
    const child = spawn(command, args || [], {
      shell: args === undefined,
      env: process.env,
      detached: processGroup,
      stdio: onReady ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    });
    // Bridges may signal readiness on a dedicated pipe without adding control
    // messages to the engine's stdout/stderr logs.
    if (onReady) child.stdio[3]?.once('data', onReady);
    let stdout = '';
    let stderr = '';
    let isTimedOut = false;

    let escalation: NodeJS.Timeout | undefined;
    const signalEngine = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (processGroup) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') console.error(error);
      }
    };

    const timer = setTimeout(() => {
      isTimedOut = true;
      signalEngine('SIGTERM');
      escalation = setTimeout(() => signalEngine('SIGKILL'), 1000);
    }, timeout);

    child.stdout!.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stdout = appendOutputTail(stdout, text);
      if (onLog) {
        onLog(text);
      }
    });

    child.stderr!.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderr = appendOutputTail(stderr, text);
      if (onLog) {
        onLog(text);
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (isTimedOut) {
        clearTimeout(escalation);
        signalEngine('SIGKILL');
        const error = new Error(`Timed out after ${timeout / 1000}s: ${command}`);
        Object.assign(error, { stdout, stderr });
        reject(error);
      } else if (code !== 0) {
        const error = new Error(`Command failed (${signal ?? `exit ${code}`}): ${command}\n${stderr || stdout}`);
        (error as Error & { code?: number | null; stdout?: string; stderr?: string }).code = code;
        (error as Error & { code?: number | null; stdout?: string; stderr?: string }).stdout = stdout;
        (error as Error & { code?: number | null; stdout?: string; stderr?: string }).stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}
