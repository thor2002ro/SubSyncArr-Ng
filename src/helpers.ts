import type { Diagnostics } from './subtitleAnalysis';
import { currentSignal, runSetting } from './runSettings';
import { spawn } from 'child_process';
import { createInterface } from 'readline';
import { Readable } from 'stream';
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
  unsupported?: boolean;
  repaired?: boolean;
  diagnostics?: Diagnostics;
  invalidInput?: boolean;
  translation?: { success: boolean; message: string; skipped?: boolean };
}

export function remainingTimeout(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Timed out during subtitle processing');
  return remaining;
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

function appendOutputTail(output: string, chunk: string, limit = ENGINE_OUTPUT_LIMIT): string {
  const combined = output + chunk;
  return combined.length > limit ? '[earlier output truncated]\n' + combined.slice(-limit) : combined;
}

export function execPromise(
  command: string,
  timeoutMs?: number,
  onLog?: (chunk: string) => void,
  args?: string[],
  onReady?: (line: string) => void,
  stdoutLimit = ENGINE_OUTPUT_LIMIT,
): Promise<{ stdout: string; stderr: string }> {
  const timeout = timeoutMs ?? getTimeoutMs();
  return new Promise((resolve, reject) => {
    const cancellation = currentSignal();
    cancellation?.throwIfAborted();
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
    if (onReady && child.stdio[3] instanceof Readable) createInterface({ input: child.stdio[3] }).once('line', onReady);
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

    const terminate = () => {
      if (escalation) return;
      signalEngine('SIGTERM');
      escalation = setTimeout(() => signalEngine('SIGKILL'), 1000);
    };
    cancellation?.addEventListener('abort', terminate, { once: true });
    const timer = setTimeout(() => {
      isTimedOut = true;
      terminate();
    }, timeout);

    child.stdout!.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stdout = appendOutputTail(stdout, text, stdoutLimit);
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
      cancellation?.removeEventListener('abort', terminate);
      if (isTimedOut || cancellation?.aborted) {
        clearTimeout(escalation);
        signalEngine('SIGKILL');
        if (cancellation?.aborted) return reject(cancellation.reason);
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
