import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync } from 'fs';
import { currentSignal, runSetting } from './runSettings';
import { isNonEmptyFile, remainingTimeout } from './helpers';

const timestamp = /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})$/;

function milliseconds(value: string): number {
  const match = timestamp.exec(value);
  if (!match) return NaN;
  const [, hours, minutes, seconds, fraction] = match.map(Number);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + fraction;
}

export function validateSrt(path: string) {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular subtitle file');
  const cues = readFileSync(path, 'utf8')
    .trim()
    .split(/\r?\n(?:[ \t]*\r?\n)+/);
  return cues.map((cue, index) => {
    const [number, timing = '', ...text] = cue.split(/\r?\n/);
    const [start, end, extra] = timing.trim().split(/\s+-->\s+/);
    const from = milliseconds(start);
    const to = milliseconds(end);
    if (
      !/^\d+$/.test(number.trim()) ||
      extra !== undefined ||
      !(from < to) ||
      !text.join('').trim() ||
      text.some((line) => /^\s*\d+:\d+:\d+.*-->/.test(line)) ||
      cue.includes('\0')
    ) {
      throw new Error(`Invalid SRT cue ${index + 1} in ${path}`);
    }
    return { from, to };
  });
}

export function checkTiming(source: string, staged: string, translation = false) {
  const before = validateSrt(source);
  const after = validateSrt(staged);
  if (before.length !== after.length) throw new Error(`Cue count changed from ${before.length} to ${after.length}`);
  const limit = Number(runSetting('maxShift') ?? 120) * 1000;
  const span = before[before.length - 1].to - before[0].from;
  const offset = after[0].from - before[0].from;
  for (const [i, cue] of after.entries()) {
    const start = cue.from - before[i].from;
    const end = cue.to - before[i].to;
    if (translation) {
      if (start || end) throw new Error(`Translation changed timestamps at cue ${i + 1}`);
      continue;
    }
    if (Math.max(Math.abs(start), Math.abs(end)) > limit) throw new Error(`Excessive offset at cue ${i + 1}`);
    if (Math.abs(end - start) > Math.max(1000, (before[i].to - before[i].from) * 0.5))
      throw new Error(`Suspicious duration at cue ${i + 1}`);
    if (Math.abs(start - offset) > Math.max(5000, span * 0.05)) throw new Error(`Excessive drift at cue ${i + 1}`);
  }
}

export function publishSubtitle(
  staged: string,
  destination: string,
  source: string,
  deadline: number,
  translation = false,
  replace = !!runSetting('force'),
): boolean {
  currentSignal()?.throwIfAborted();
  checkTiming(source, staged, translation);
  const existing = lstatSync(destination, { throwIfNoEntry: false });
  remainingTimeout(deadline);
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
