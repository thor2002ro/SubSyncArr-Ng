import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync } from 'fs';
import { runSetting } from './runSettings';
import { isNonEmptyFile } from './helpers';

const timestamp = /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})$/;

function milliseconds(value: string): number {
  const match = timestamp.exec(value);
  if (!match) return NaN;
  const [, hours, minutes, seconds, fraction] = match.map(Number);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + fraction;
}

export function validateSrt(path: string): void {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular subtitle file');
  const cues = readFileSync(path, 'utf8')
    .trim()
    .split(/\r?\n(?:[ \t]*\r?\n)+/);
  for (const [index, cue] of cues.entries()) {
    const [number, timing = '', ...text] = cue.split(/\r?\n/);
    const [start, end, extra] = timing.trim().split(/\s+-->\s+/);
    if (
      !/^\d+$/.test(number.trim()) ||
      extra !== undefined ||
      !(milliseconds(start) < milliseconds(end)) ||
      !text.join('').trim() ||
      text.some((line) => line.includes('-->')) ||
      cue.includes('\0')
    ) {
      throw new Error(`Invalid SRT cue ${index + 1} in ${path}`);
    }
  }
}

export function publishSubtitle(staged: string, destination: string, replace = !!runSetting('force')): boolean {
  validateSrt(staged);
  const existing = lstatSync(destination, { throwIfNoEntry: false });
  if (replace) {
    if (existing && !existing.isFile()) throw new Error(`Output is not a regular file: ${destination}`);
    renameSync(staged, destination);
    return true;
  }
  if (existing?.isFile() && existing.size === 0) unlinkSync(destination);
  try {
    linkSync(staged, destination);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' && isNonEmptyFile(destination)) return false;
    throw error;
  }
}
