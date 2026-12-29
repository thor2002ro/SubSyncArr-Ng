import chardet from 'chardet';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeEmptyCues, validateSrt } from './subtitleOutput';

export async function withUtf8Subtitle<T>(
  srtPath: string,
  onLog: ((chunk: string, event?: 'repair') => void) | undefined,
  process: (utf8Path: string, repaired: boolean) => Promise<T>,
): Promise<T> {
  const source = await readFile(srtPath);
  let decoded: string;
  let encoding: string | null = null;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(source);
  } catch {
    encoding = chardet.detect(source);
    if (!encoding) throw new Error(`Could not detect subtitle encoding: ${srtPath}`);
    try {
      decoded = new TextDecoder(encoding, { fatal: true }).decode(source);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Unsupported or invalid subtitle encoding ${encoding}: ${srtPath}: ${reason}`);
    }
  }

  const { subtitle, removed } = removeEmptyCues(decoded);
  if (!encoding && !removed.length) return process(srtPath, false);

  const directory = await mkdtemp(join(tmpdir(), 'subsyncarr-utf8-'));
  const path = join(directory, 'input.srt');
  try {
    await writeFile(path, subtitle, 'utf8');
    if (encoding) onLog?.(`Detected ${encoding} subtitle encoding; using a temporary UTF-8 copy\n`);
    if (removed.length) {
      validateSrt(path);
      const numbers = removed.slice(0, 20).join(', ') + (removed.length > 20 ? ', …' : '');
      const repair = `Removed ${removed.length} empty SRT cue${removed.length === 1 ? '' : 's'} (${numbers}) from temporary input. Original preserved: ${srtPath}`;
      if (onLog) onLog(repair, 'repair');
      else console.log(repair);
    }
    return await process(path, removed.length > 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
