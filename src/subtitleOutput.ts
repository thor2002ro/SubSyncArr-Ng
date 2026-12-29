import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync } from 'fs';
import { currentSignal, runSetting } from './runSettings';
import { isNonEmptyFile, remainingTimeout } from './helpers';

import { Diagnostics, validatedTimings } from './subtitleAnalysis';

export function validateSrt(path: string) {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular subtitle file');
  return validatedTimings(readFileSync(path, 'utf8'), path);
}

function checkFit(output: string, info: Diagnostics) {
  const match = /fit:\s*(\d+)\s+points?,\s*correlation\s+([+-]?(?:[\d.]+(?:e[+-]?\d+)?|nan|inf))/i.exec(output);
  if (!match) return;
  info.points = Number(match[1]);
  info.correlation = Number(match[2]);
  const min = Number(runSetting('minCorrelation') ?? 0.9);
  const points = Number(runSetting('minPoints') ?? 3);
  const weak =
    !Number.isFinite(info.correlation) || info.correlation > 1 || info.correlation < min || info.points < points;
  info.confidence = weak ? 'Low' : info.correlation >= 0.98 && info.points >= 10 ? 'High' : 'Moderate';
  if (weak)
    throw new Error(
      `Low confidence: correlation ${info.correlation}, ${info.points} points (minimum ${min}, ${points} points)`,
    );
}

export function checkTiming(source: string, staged: string, translation = false, info: Diagnostics = {}) {
  const before = validateSrt(source);
  const after = validateSrt(staged);
  if (before.length !== after.length) throw new Error(`Cue count changed from ${before.length} to ${after.length}`);
  const limit = Number(runSetting('maxShift') ?? 120) * 1000;
  const span = before[before.length - 1].to - before[0].from;
  const offset = after[0].from - before[0].from;
  info.offsetMs = offset;
  info.maxShiftMs = 0;
  info.driftMs = 0;
  for (const [i, cue] of after.entries()) {
    const start = cue.from - before[i].from;
    const end = cue.to - before[i].to;
    info.maxShiftMs = Math.max(info.maxShiftMs, Math.abs(start), Math.abs(end));
    info.driftMs = Math.max(info.driftMs, Math.abs(start - offset));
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
  {
    translation = false,
    replace = !!runSetting('force'),
    info = {},
    fit,
  }: { translation?: boolean; replace?: boolean; info?: Diagnostics; fit?: string } = {},
): boolean {
  currentSignal()?.throwIfAborted();
  checkTiming(source, staged, translation, info);
  if (fit) checkFit(fit, info);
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
