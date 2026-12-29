import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { currentSignal, runSetting } from './runSettings';
import { join } from 'path';
import { execPromise, isNonEmptyFile, remainingTimeout } from './helpers';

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

function timestamp(ms: number) {
  const pad = (n: number) => String(Math.floor(n)).padStart(2, '0');
  return `${pad(ms / 3600000)}:${pad((ms / 60000) % 60)}:${pad((ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`;
}

export function estimateDelay(starts: number[], onsets: number[], candidates = Array.from(starts.keys())) {
  // A pair must be unique in both directions within the search window.
  const windowMs = 750;
  const offsets: number[] = [];
  let i = 0;
  if (starts.some((start, j) => j > 0 && start < starts[j - 1])) return;
  for (const j of candidates) {
    const start = starts[j];
    while (i < onsets.length && onsets[i] < start - windowMs) i++;
    if (i === onsets.length) break;
    const onset = onsets[i];
    if (onset > start + windowMs || onsets[i + 1] <= start + windowMs) continue;
    if (starts[j - 1] >= onset - windowMs || starts[j + 1] <= onset + windowMs) continue;
    offsets.push(onset - start);
  }
  if (offsets.length < 6 || offsets.length < candidates.length / 2) return;
  offsets.sort((a, b) => a - b);
  const median = offsets[Math.floor(offsets.length / 2)];
  const matches = offsets.filter((offset) => Math.abs(offset - median) <= 150).length;
  if (matches >= 6 && matches >= offsets.length * 0.7) return { median, matches };
}

export async function adjustTiming(
  staged: string,
  video: string | undefined,
  engine: 'whisper' | 'sphinx' | 'vosk' | 'ffsubsync' | 'alass' | 'autosubsync',
  deadline: number,
  info: Diagnostics,
  log?: (message: string) => void,
  stream?: string,
) {
  if (!lstatSync(staged).isFile()) throw new Error('Expected a regular subtitle file');
  const text = readFileSync(staged, 'utf8');
  const cues = validatedTimings(text, staged);
  const manual = runSetting(`${engine}Delay`);
  let delay = Number(manual ?? 0);
  info.delaySource = manual != null ? 'manual' : 'engine default';
  const calibrate = runSetting('calibrate') ?? engine !== 'whisper';
  if (video && calibrate) {
    const start = Math.max(0, cues[0].from - 2000);
    // Short-gap cues cannot vote, but can still make a nearby onset ambiguous.
    const starts = cues.map((cue) => cue.from - start);
    const candidates = starts.flatMap((time, i) =>
      time < 299000 && (!i || cues[i].from - cues[i - 1].to >= 400) ? [i] : [],
    );
    if (candidates.length >= 6 && remainingTimeout(deadline) > 2000) {
      try {
        const { stdout } = await execPromise(
          '/opt/ffsubsync/bin/python',
          Math.min(15000, remainingTimeout(deadline) - 1000),
          undefined,
          [
            join(__dirname, 'speechOnsets.py'),
            video,
            stream ? '0:' + (Number(stream) - 1) : '0:a:0',
            String(start / 1000),
          ],
        );
        const estimate = estimateDelay(starts, JSON.parse(stdout), candidates);
        if (estimate) {
          info.residualBeforeMs = estimate.median;
          info.onsetMatches = estimate.matches;
          if (manual == null) {
            delay = estimate.median;
            info.delaySource = 'speech calibration';
          }
        }
      } catch {
        currentSignal()?.throwIfAborted();
        log?.('Speech calibration unavailable. Keeping configured delay.\n');
      }
    }
  }
  currentSignal()?.throwIfAborted();
  // Clamp once for the whole file to preserve cue durations and spacing.
  const requested = delay;
  for (const cue of cues) delay = Math.max(delay, -cue.from);
  if (delay !== requested) info.delaySource += ` (limited from ${requested} ms to avoid negative timestamps)`;
  info.delayMs = delay;
  if (info.residualBeforeMs != null) info.residualAfterMs = info.residualBeforeMs - delay;
  log?.(
    `Subtitle delay ${delay} ms (${info.delaySource})` +
      (info.residualBeforeMs == null
        ? ''
        : ` · estimated speech gap ${info.residualBeforeMs} → ${info.residualAfterMs} ms`) +
      '\n',
  );
  if (!delay) return;
  let index = 0;
  const shifted = text.replace(/^[ \t]*\d{2,}:\d\d:\d\d[,.]\d{3}\s+-->\s+\d{2,}:\d\d:\d\d[,.]\d{3}/gm, () => {
    const cue = cues[index++];
    return timestamp(cue.from + delay) + ' --> ' + timestamp(cue.to + delay);
  });
  if (index !== cues.length) throw new Error('Could not adjust all subtitle timestamps');
  writeFileSync(staged + '.shift', shifted, { flag: 'wx' });
  renameSync(staged + '.shift', staged);
}
