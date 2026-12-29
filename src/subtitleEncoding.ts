import chardet from 'chardet';
import { link, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { analyzeSubtitle, Diagnostics, repairMessage, SubtitleInputError } from './subtitleAnalysis';
import { currentSignal } from './runSettings';

export async function inspectSubtitle(srtPath: string, info: Diagnostics) {
  const source = await readFile(srtPath);
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(source);
  } catch {
    const encoding = chardet.detect(source);
    if (!encoding) throw new SubtitleInputError(`Could not detect subtitle encoding: ${srtPath}`);
    try {
      decoded = new TextDecoder(encoding, { fatal: true }).decode(source);
      info.encoding = encoding;
    } catch (error) {
      throw new SubtitleInputError(
        `Unsupported or invalid subtitle encoding ${encoding}: ${srtPath}: ${String(error)}`,
      );
    }
  }
  return analyzeSubtitle(decoded, srtPath, info);
}

export async function repairCopy(srtPath: string, subtitle: string) {
  const output = srtPath.replace(/\.srt$/i, '.repaired.srt');
  const dir = await mkdtemp(join(dirname(srtPath), '.subsync-'));
  try {
    const temp = join(dir, 'output.srt');
    await writeFile(temp, subtitle);
    currentSignal()?.throwIfAborted();
    await link(temp, output);
    return output;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function withUtf8Subtitle<T>(
  srtPath: string,
  onLog: ((chunk: string, event?: 'repair') => void) | undefined,
  process: (utf8Path: string, repaired: boolean) => Promise<T>,
  info: Diagnostics = {},
): Promise<T> {
  const subtitle = await inspectSubtitle(srtPath, info);
  for (const warning of info.warnings ?? [])
    (onLog ?? console.warn)(`${warning.kind} (${warning.count}) ${warning.cues.join(', ')}`);
  if (!info.encoding && !info.repairs?.length) return process(srtPath, false);
  const directory = await mkdtemp(join(tmpdir(), 'subsyncarr-utf8-'));
  const path = join(directory, 'input.srt');
  try {
    await writeFile(path, subtitle, 'utf8');
    if (info.encoding) onLog?.(`Detected ${info.encoding} subtitle encoding; using a temporary UTF-8 copy\n`);
    if (info.repairs?.length) {
      const repair = repairMessage(info, srtPath);
      if (onLog) onLog(repair, 'repair');
      else console.log(repair);
    }
    return await process(path, !!info.repairs?.length);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
