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

// Look for a recurring offset across nearby lines. A single nearby sound is ambiguous.
function dominantOffset(offsets: number[], timing: TimingProfile, minimum = 6, range = timing.range) {
  offsets.sort((a, b) => a - b);
  let best = 0;
  let count = 0;
  let end = 0;
  const counts = offsets.map((offset, i) => {
    while (end < offsets.length && offsets[end] - offset <= timing.band) end++;
    if (end - i > count) {
      count = end - i;
      best = i;
    }
    return end - i;
  });
  // Reject clusters no denser than twice the uniform background rate.
  if (count < minimum || count <= (offsets.length * timing.band) / range) return;
  if (counts.some((n, i) => (i >= best + count || i + n <= best) && n * 1.3 >= count)) return;
  return offsets[best + Math.floor(count / 2)];
}

// Scale the timing search to the dialogue cadence. Match statistics use the same units throughout.
function timingProfile(cues: { from: number; to: number }[], strong: number[]) {
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const duration = median(cues.map((cue) => cue.to - cue.from));
  const gaps = cues
    .slice(1)
    .map((cue, i) => cue.from - cues[i].to)
    .filter((gap) => gap > 0);
  const interval = strong.length > 10 ? median(strong.slice(1).map((t, i) => t - strong[i])) : median(gaps) || duration;

  const cadence =
    median(
      cues
        .slice(1)
        .map((cue, i) => cue.from - cues[i].from)
        .filter((gap) => gap > 0),
    ) || duration;
  const scene = Math.min(Math.max(interval, duration / 2), 2 * cadence);
  const pause = Math.max(300, Math.min(duration / 2, scene / 3));
  const isolation = Math.max(300, pause / 2);
  const nearby = 6 * Math.max(scene, cadence);
  const range = Math.max(duration, cadence / 2);
  const band = Math.max(300, isolation / 2);
  // Aggregate in whole minutes to avoid moving the grid on small timestamp changes.
  const minute = 60 * 1000;
  const step = minute * Math.max(1, Math.round((cadence * Math.sqrt(cues.length)) / minute));
  const context = Math.round((nearby * 6) / step);
  const radius = step * (context + 0.5);
  return { duration, pause, isolation, step, nearby, radius, scene, range, band, cadence };
}
type TimingProfile = ReturnType<typeof timingProfile>;

// Advance the left edge in cue order and reuse the same window for competing offsets.
function nearbyVotes(starts: number[], rises: number[], timing: TimingProfile) {
  let firstCue = 0;
  let firstRise = 0;
  return (time: number, eligible?: (index: number) => boolean) => {
    while (starts[firstCue] < time - timing.nearby) firstCue++;
    while (rises[firstRise] < time - timing.nearby - timing.range - timing.isolation) firstRise++;
    return (offset: number) => {
      let matches = 0;
      let total = 0;
      let error = 0;
      let k = firstRise;
      for (let j = firstCue; starts[j] <= time + timing.nearby; j++) {
        if ((eligible && !eligible(j)) || (j > firstCue && starts[j] - starts[j - 1] <= timing.isolation)) continue;
        const target = starts[j] + offset;
        while (Math.abs(rises[k + 1] - target) < Math.abs(rises[k] - target)) k++;
        if (Math.abs(rises[k] - target) <= timing.isolation / 2) {
          matches++;
          error += Math.abs(rises[k] - target);
        }
        total++;
      }
      return { matches, total, error };
    };
  };
}

function whisperShifts(
  cues: { from: number; to: number }[],
  starts: number[],
  onsets: number[],
  strong: Set<number>,
  timing: TimingProfile,
  rises: number[] = [],
) {
  if (starts.some((start, i) => i && start < starts[i - 1])) return [];
  const anchors: { time: number; shift: number }[] = [];
  let first = 0;
  let onset = 0;
  // Skip empty intervals in sparse files.
  let previous = -Infinity;
  for (const start of starts) {
    const time = starts[0] + Math.round((start - starts[0]) / timing.step) * timing.step;
    if (time === previous) continue;
    previous = time;
    while (starts[first] < time - timing.radius) first++;
    while (onsets[onset] < time - timing.radius - timing.range) onset++;
    const offsets: number[] = [];
    let j = onset;
    for (let i = first; starts[i] <= time + timing.radius; i++) {
      // Do not let simultaneous lines vote repeatedly for the same onset.
      if (i && starts[i] - starts[i - 1] <= timing.band) continue;
      while (onsets[j] < starts[i] - timing.range) j++;
      for (let k = j; onsets[k] <= starts[i] + timing.range; k++) offsets.push(onsets[k] - starts[i]);
    }
    const shift = dominantOffset(offsets, timing);
    if (shift != null) anchors.push({ time, shift });
  }
  if (!anchors.length) return [];
  // A local estimate can come from the other side of a scene cut.
  const neighbors = nearbyVotes(starts, rises, timing);
  function localShift(time: number, proposed: number, carried: number) {
    if (!rises.length) return proposed;
    const votes = neighbors(time);
    const { matches, total } = votes(proposed);
    if (Math.abs(proposed) >= timing.pause && total >= 6) {
      const original = votes(0).matches;
      if (original >= total * 0.75 && original > matches * 1.5) return 0;
    }
    if (Math.abs(proposed - carried) > timing.isolation) {
      const previous = votes(carried).matches;
      if (previous > matches && previous >= Math.ceil(total / 2)) return carried;
    }
    return proposed;
  }
  let next = 0;
  let end = -Infinity;
  let shift = 0;
  const shifts = cues.map(({ from, to }, i) => {
    // Change timing only across pauses, preserving durations and existing overlaps.
    if (from - end >= timing.pause) {
      while (
        next + 1 < anchors.length &&
        Math.abs(anchors[next + 1].time - starts[i]) < Math.abs(anchors[next].time - starts[i])
      )
        next++;
      const anchor = anchors[next];
      let proposed = 0;
      if (Math.abs(anchor.time - starts[i]) <= timing.radius) proposed = anchor.shift;
      else {
        // Bridge one missing interval only when the estimates on both sides agree.
        const other = anchors[next + (anchor.time < starts[i] ? 1 : -1)];
        if (
          other &&
          Math.abs(other.time - anchor.time) <= timing.step + 2 * timing.radius &&
          Math.abs(other.shift - anchor.shift) <= timing.band
        )
          proposed = Math.round((anchor.shift + other.shift) / 2);
      }
      proposed = Math.max(-from, localShift(starts[i], proposed, shift));
      if (from + proposed > end + shift) shift = proposed;
    }
    end = Math.max(end, to);
    return shift;
  });

  // Refine isolated starts without letting a single sound move the whole group.
  end = -Infinity;
  onset = 0;
  next = 0;
  for (const [i, cue] of cues.entries()) {
    const start = starts[i] + shifts[i];
    while (onsets[onset] < start - timing.isolation) onset++;
    while (next < anchors.length && anchors[next].time < starts[i] - timing.radius) next++;
    const gap = cue.from + shifts[i] - end;
    const delta = onsets[onset] - start;
    if (
      gap >= timing.band &&
      gap + delta >= 80 &&
      anchors[next]?.time <= starts[i] + timing.radius &&
      strong.has(onsets[onset]) &&
      Math.abs(delta) <= timing.isolation * 0.75 &&
      (onset + 1 === onsets.length || onsets[onset + 1] > start + timing.isolation)
    ) {
      const room = i + 1 < cues.length ? cues[i + 1].from + shifts[i + 1] - cue.to - shifts[i] : Infinity;
      if (room >= 80) shifts[i] += Math.min(room - 80, Math.round(delta * 0.75));
    }
    end = Math.max(end, cue.to + shifts[i]);
  }
  return shifts;
}

// Compare speech starts with caption times or, without captions, sharp rises in speech energy.
function refineGroups(
  cues: { from: number; to: number }[],
  starts: number[],
  shifts: number[],
  ends: number[],
  speech: number[],
  referenceTimes: number[],
  audioOnly: boolean,
  timing: TimingProfile,
  baseline: number[],
) {
  const groupRange = timing.cadence / 2;
  // Level rises can lag a spoken onset by a few 20 ms frames.
  const endpointTolerance = timing.band + (audioOnly ? 50 : 0);
  let first = 0;
  let previousEnd = -Infinity;
  let end = -Infinity;
  let voice = 0;
  let marker = 0;
  const spoken: number[] = [];
  const referenceOffsets: number[] = [];
  for (let i = 0; i < cues.length; i++) {
    const time = starts[i] + shifts[i];
    if (i === first || starts[i] - starts[i - 1] > timing.band) {
      while (speech[voice] < time - groupRange) voice++;
      while (referenceTimes[marker] < time - groupRange) marker++;
      for (let j = voice; speech[j] <= time + groupRange; j++) spoken.push(speech[j] - time);
      for (let j = marker; referenceTimes[j] <= time + groupRange; j++) referenceOffsets.push(referenceTimes[j] - time);
    }
    end = Math.max(end, cues[i].to + ends[i]);
    const nextStart = i + 1 < cues.length ? cues[i + 1].from + shifts[i + 1] : Infinity;
    if (shifts[i + 1] === shifts[i] && nextStart - end < Math.max(timing.scene, timing.duration)) continue;
    const size = i + 1 - first;
    if (size >= 6) {
      // Overriding an existing correction requires a majority from each source.
      const majority = Math.max(5, Math.floor(size / 2) + 1);
      const offset = dominantOffset(spoken, timing, shifts[i] ? majority : 6, groupRange);
      const reference = dominantOffset(
        referenceOffsets,
        timing,
        shifts[i] ? majority : Math.max(6, Math.ceil(size / 2)),
        groupRange,
      );
      if (
        offset != null &&
        reference != null &&
        Math.abs(offset) >= timing.pause * (shifts[i] ? 0.75 : 1) &&
        Math.abs(offset - reference) <= timing.band &&
        // A majority in the middle must not pull a correctly timed neighbour along.
        (!shifts[i] ||
          [first, i].every((k) =>
            referenceTimes.some((t) => Math.abs(t - starts[k] - shifts[k] - offset) <= endpointTolerance),
          )) &&
        cues[first].from + shifts[first] + offset >= Math.max(0, previousEnd + 80) &&
        end + offset <= nextStart - 80
      ) {
        for (let j = first; j <= i; j++) {
          shifts[j] += offset;
          ends[j] += offset;
          baseline[j] += offset;
        }
        end += offset;
      }
    }
    previousEnd = end;
    spoken.length = referenceOffsets.length = 0;
    first = i + 1;
  }
}

// A scene estimate can carry across a cut. Check isolated lines separately.
function correctOutliers(
  cues: { from: number; to: number }[],
  starts: number[],
  shifts: number[],
  strong: number[],
  timing: TimingProfile,
  evidence: {
    captions?: number[];
    sustained?: Record<number, number>;
    rises?: number[];
    prominent?: number[];
    starts: number[];
    onsetSupport?: Record<number, number>;
    restarts?: number[];
  },
) {
  const { captions = [], sustained = {}, rises = [], prominent = [], restarts = [] } = evidence;
  const ends = [...shifts];
  let end = -Infinity;
  let voice = 0;
  let caption = 0;
  let restart = 0;
  for (const [i, cue] of cues.entries()) {
    const start = starts[i] + shifts[i];
    const gap = cue.from + shifts[i] - end;
    end = Math.max(end, cue.to + shifts[i]);
    if (gap < timing.scene) continue;
    while (strong[voice] < start - timing.scene / 2) voice++;
    while (captions[caption] < start - timing.scene / 2 - 100) caption++;
    const delta = strong[voice] - start;
    const mark = captions[caption];
    while (restarts[restart] < start + timing.isolation) restart++;
    const speech = captions.length ? sustained[mark] : restarts[restart];
    // A short noise can trigger the detector before sustained dialogue begins.
    let nearby = voice;
    while (strong[nearby] < start - timing.isolation) nearby++;
    if (
      Math.abs(strong[nearby] - start) <= timing.isolation &&
      speech != null &&
      (captions.length ? mark - start >= timing.isolation : speech - strong[nearby] >= timing.pause) &&
      speech > start &&
      !rises.some((t) => t > strong[nearby] + 400 && t < speech - 100) &&
      speech - start <= timing.scene / 2 &&
      !(captions[caption + 1] <= start + timing.scene / 2 + 100) &&
      !(strong[nearby + 1] <= start + timing.scene / 2)
    ) {
      const move = speech - start - 80;
      const room = i + 1 < cues.length ? cues[i + 1].from + shifts[i + 1] - end - 80 : Infinity;
      const extend = Math.min(move, Math.max(0, room));
      const duration = cue.to - cue.from;
      if (duration - move + extend >= Math.max(1000, duration / 2)) {
        shifts[i] += move;
        ends[i] += extend;
        end += extend;
      }
      continue;
    }
    if (
      !(Math.abs(delta) > timing.isolation && Math.abs(delta) <= timing.scene / 2) ||
      strong[voice + 1] <= start + timing.scene / 2
    )
      continue;
    if (captions.length) {
      const lag = strong[voice] - mark;
      if (
        !(lag >= 0 && lag <= 250) ||
        (i ? captions[caption + 1] <= start + timing.scene / 2 + 100 : caption !== 0 || voice !== 0)
      )
        continue;
    } else {
      if (
        evidence.starts.some(
          (t) => Math.abs(t - start) <= timing.isolation && rises.some((r) => Math.abs(t - r) <= timing.isolation / 2),
        )
      )
        continue;
      if (
        (!prominent.includes(strong[voice]) && !evidence.onsetSupport?.[strong[voice]]) ||
        !rises.some((t) => Math.abs(t - strong[voice]) <= 80)
      )
        continue;
    }
    if (delta > 0) {
      // Keep the following cue untouched and leave at least two thirds of the reading time.
      if (cue.to - cue.from < 3 * delta) continue;
    } else {
      ends[i] += delta;
    }
    shifts[i] += delta;
  }
  return ends;
}

// Adjust only the start after a pause so the next line keeps its reading time.
function refineCueStarts(
  cues: { from: number; to: number }[],
  starts: number[],
  shifts: number[],
  ends: number[],
  strong: Set<number>,
  timing: TimingProfile,
  evidence: {
    starts: number[];
    rises: number[];
    prominent?: number[];
    attackEdges?: Record<number, [number, number]>;
    strictStarts?: number[];
    restarts?: number[];
    clearRises?: number[];
    onsetSupport?: Record<number, number>;
  },
  baseline: number[],
) {
  const { starts: speech, rises, onsetSupport: support = {} } = evidence;
  const prominent = new Set(evidence.prominent);
  const clearRises = new Set(evidence.clearRises);
  const strict = evidence.strictStarts ?? [];
  const restarts = new Set(evidence.restarts);
  let confirmedVoice = 0;
  let nextRise = 0;
  let rise = 0;
  const offsets = starts.map((time, i) => {
    const start = time + shifts[i];
    while (rises[rise] < start - timing.isolation) rise++;
    if (rises[rise] <= start + timing.pause && !(rises[rise + 1] <= start + timing.pause)) return rises[rise] - start;
  });

  // Use isolated onsets to estimate this file's normal timing error.
  let voice = 0;
  const distances: number[] = [];
  const voices = starts.map((time, i) => {
    const start = time + shifts[i];
    while (speech[voice] < start - timing.isolation) voice++;
    if (
      strong.has(speech[voice]) &&
      speech[voice] <= start + timing.isolation &&
      !(speech[voice + 1] <= start + timing.isolation)
    )
      distances.push(Math.abs(speech[voice] - start));
    return voice;
  });
  // A decile needs at least ten observations.
  if (distances.length < 10) return;
  distances.sort((a, b) => a - b);
  const tolerance = distances[Math.floor(distances.length * 0.9)];
  const lead = distances[Math.floor(distances.length / 2)];
  let end = -Infinity;
  for (const [i, cue] of cues.entries()) {
    const gap = cue.from + shifts[i] - end;
    end = Math.max(end, cue.to + ends[i]);
    if (gap < timing.band || shifts[i] !== ends[i]) continue;
    const start = starts[i] + shifts[i];
    const voice = voices[i];
    // Confirm an earlier phrase with the stricter detector or the next line.
    while (strict[confirmedVoice] < start - timing.pause) confirmedVoice++;
    const early = speech[voice - 1];
    if (
      gap >= timing.pause &&
      early != null &&
      start - early < Math.min(gap, cue.to - cue.from) / 2 &&
      support[early] &&
      strong.has(early) &&
      speech[voice] > start + timing.isolation
    ) {
      const confirmedEarly =
        clearRises.has(early) &&
        prominent.has(early) &&
        Math.abs(strict[confirmedVoice] - early) <= timing.band / 2 &&
        !(strict[confirmedVoice + 1] <= start + timing.isolation);
      const nextAgrees =
        i + 1 < cues.length &&
        shifts[i] === shifts[i + 1] &&
        Math.abs(speech[voice] - early - (starts[i + 1] - starts[i])) <= timing.isolation / 2 &&
        strong.has(speech[voice]);
      if (confirmedEarly || nextAgrees) {
        shifts[i] += early - start;
        continue;
      }
    }
    const onset = speech[voice];
    if (onset == null) continue;
    const delta = onset - start;
    const duration = cue.to - cue.from;
    // A weak attack can start the normal detector before the actual words.
    if (
      strict.length &&
      gap >= timing.isolation &&
      Math.abs(delta) <= timing.band / 2 &&
      strong.has(onset) &&
      !prominent.has(onset) &&
      (support[onset] ?? 0) < 400
    ) {
      let j = confirmedVoice;
      while (strict[j] < start - timing.isolation) j++;
      while (rises[nextRise] < start + timing.isolation) nextRise++;
      const attack = rises[nextRise];
      const spoken = strict[j];
      if (
        attack <= start + timing.pause &&
        !(rises[nextRise + 1] <= start + timing.pause) &&
        Math.abs(spoken - attack) <= timing.isolation / 2 &&
        !(strict[j + 1] <= start + timing.pause) &&
        (!support[onset] || (prominent.has(attack) && restarts.has(attack)))
      ) {
        const move = Math.min(attack, spoken) - start - lead;
        const extend = Math.max(0, move + Math.max(1000, duration / 2) - duration);
        const next = i + 1 < cues.length ? cues[i + 1].from + shifts[i + 1] : Infinity;
        if (move > 0 && end + extend <= next - 80) {
          shifts[i] += move;
          // Do not let the neighboring vote select the rejected transient again.
          baseline[i] = shifts[i];
          ends[i] += extend;
          end += extend;
          continue;
        }
      }
    }
    const isolated = !(speech[voice + 1] <= start + timing.isolation);
    const edge = evidence.attackEdges?.[onset];
    // Stop at the nearer edge when speech and sustained energy disagree.
    const aligned = edge == null ? undefined : Math.min(edge[1], Math.max(start, edge[0])) - start;
    // When the next cue prevents a full shift, use the measured lead for a confirmed start.
    const crowded = i + 1 < cues.length && cues[i + 1].from + shifts[i + 1] - end < timing.band;
    const confirmed = crowded && strong.has(onset) && rises.some((t) => Math.abs(t - onset) <= timing.band);
    const threshold = confirmed ? lead : tolerance;
    if (gap >= timing.pause && isolated && delta < -threshold && gap + delta >= 80 && support[onset] >= 200) {
      shifts[i] += delta;
      continue;
    }
    if (
      (delta > 0 || prominent.has(onset) || offsets[i] != null) &&
      isolated &&
      aligned != null &&
      Math.abs(delta) <= Math.min(tolerance, timing.band) &&
      gap + aligned >= timing.band &&
      aligned <= duration - 1000
    ) {
      shifts[i] += aligned;
      continue;
    }
    if (gap < timing.pause) continue;
    const offset = offsets[i];
    const matches = new Set<number>();
    let preceding = false;
    for (let j = Math.max(0, i - 5); j <= i + 5 && j < cues.length; j++) {
      const other = offsets[j];
      if (other == null || Math.abs(starts[j] - starts[i]) > timing.nearby) continue;
      if (j < i && Math.abs(other - delta) <= timing.isolation / 3) preceding = true;
      if (offset != null && Math.abs(other - offset) <= timing.band) matches.add(starts[j] + shifts[j] + other);
    }
    let move = 0;
    if (
      delta > threshold &&
      delta < duration / 2 &&
      isolated &&
      ((delta <= timing.isolation && support[onset] >= 400) ||
        (preceding && strong.has(onset) && !(speech[voice + 1] <= start + timing.pause)))
    ) {
      move = Math.max(aligned ?? 0, delta - lead);
    } else if (offset != null && offset > tolerance) {
      const target = start + offset;
      let j = voice;
      while (speech[j] < target - 100) j++;
      if (!(speech[j] <= target + 100)) continue;
      if (matches.size >= 6) move = offset - lead;
      else if (clearRises.has(target)) {
        const earlier = speech[j - 1];
        // An unsupported VAD blip can precede a sustained, clearly louder phrase.
        if (
          earlier == null ||
          earlier < start - timing.isolation / 2 ||
          (support[speech[j]] && !support[earlier] && !strong.has(earlier))
        )
          move = support[speech[j]] ? offset - lead : offset / 2;
      }
    }
    if (move > 0) shifts[i] += Math.max(0, Math.min(duration - 1000, Math.floor(duration / 3), Math.round(move)));
  }
}

// Recheck isolated jumps after refinement so the following line keeps its own speech onset.
function refineFromNeighbors(
  cues: { from: number; to: number }[],
  starts: number[],
  shifts: number[],
  ends: number[],
  baseline: number[],
  evidence: { rises: number[]; clearRises?: number[] },
  timing: TimingProfile,
) {
  const { rises } = evidence;
  const clear = new Set(evidence.clearRises);
  const neighbors = nearbyVotes(starts, rises, timing);
  let rise = 0;
  let end = -Infinity;
  for (const [i, cue] of cues.entries()) {
    if (i) end = Math.max(end, cues[i - 1].to + ends[i - 1]);
    const jump = Math.abs(shifts[i] - baseline[i]) > timing.isolation;
    if (cue.from + baseline[i] - end < (jump ? timing.scene : timing.pause)) continue;
    const start = starts[i] + baseline[i];
    while (rises[rise] < start - timing.band / 2) rise++;
    if (rises[rise] == null) break;
    if (rises[rise] > start + timing.band / 2 || rises[rise + 1] <= start + timing.band / 2) continue;
    const offset = rises[rise] - starts[i];
    if (!jump && (!clear.has(rises[rise]) || offset <= shifts[i])) continue;
    // Require a majority after pauses, then check the competing offset against every surrounding line.
    const votes = neighbors(starts[i], (j) => j !== i && (!j || cues[j].from - cues[j - 1].to >= timing.band));
    const { matches, total, error } = votes(offset);
    if (matches < 2 || matches <= total / 2) continue;
    const all = neighbors(starts[i], (j) => j !== i);
    const proposed = all(offset);
    const current = all(shifts[i]);
    if (proposed.matches < current.matches) continue;
    if (proposed.matches === current.matches && (jump || proposed.error >= current.error)) continue;
    const minDuration = Math.max(1000, (cue.to - cue.from) / 2);
    if (!jump) {
      // For small leads keep the average uncertainty of the matching neighbours.
      const target = offset - Math.round(error / matches);
      if (target > shifts[i] && cue.to + ends[i] - cue.from - target >= minDuration) shifts[i] = target;
      continue;
    }
    const next = i + 1 < cues.length ? cues[i + 1].from + shifts[i + 1] : Infinity;
    const stop = Math.min(cue.to + offset, next - 80);
    if (cue.from + offset < 0 || stop - cue.from - offset < minDuration) continue;
    shifts[i] = offset;
    ends[i] = stop - cue.to;
  }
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
  const local = engine === 'whisper' && manual == null;
  let shifts: number[] | undefined;
  let endShifts: number[] | undefined;
  if (video && runSetting('calibrate') !== false && (engine !== 'whisper' || local)) {
    const start = Math.max(0, cues[0].from - 2000);
    // Short-gap cues cannot vote, but can still make a nearby onset ambiguous.
    const starts = cues.map((cue) => cue.from - start);
    const candidates = starts.flatMap((time, i) =>
      time < 299000 && (!i || cues[i].from - cues[i - 1].to >= 400) ? [i] : [],
    );
    if ((local ? cues.length : candidates.length) >= 6 && remainingTimeout(deadline) > 2000) {
      try {
        const timeout = Math.min(local ? 60000 : 15000, remainingTimeout(deadline) - 1000);
        const { stdout } = await execPromise(
          '/opt/ffsubsync/bin/python',
          timeout,
          undefined,
          [
            join(__dirname, 'speechOnsets.py'),
            video,
            stream ? '0:' + (Number(stream) - 1) : '0:a:0',
            String(start / 1000),
            local ? String((starts[starts.length - 1] + 2000) / 1000) : '300',
            local ? 'local' : 'global',
            String(timeout / 1000),
          ],
          undefined,
          1024 * 1024, // Full-track JSON must survive the 16 KiB engine log cap.
        );
        const onsets = JSON.parse(stdout);
        if (local) {
          const timing = timingProfile(cues, onsets.strong);
          const strong = new Set<number>(onsets.strong);
          const corrections = whisperShifts(cues, starts, onsets.starts, strong, timing, onsets.rises);
          const reference = onsets.captions ?? onsets.rises;
          if (corrections.length && reference?.length) {
            const baseline = [...corrections];
            endShifts = correctOutliers(cues, starts, corrections, onsets.strong, timing, onsets);
            refineGroups(
              cues,
              starts,
              corrections,
              endShifts,
              onsets.starts,
              reference,
              !onsets.captions,
              timing,
              baseline,
            );
            if (onsets.rises?.length)
              refineCueStarts(cues, starts, corrections, endShifts, strong, timing, onsets, baseline);
            if (!onsets.captions?.length && onsets.rises?.length)
              refineFromNeighbors(cues, starts, corrections, endShifts, baseline, onsets, timing);
          }
          if (corrections.some(Boolean) || endShifts?.some(Boolean)) {
            shifts = corrections;
            const sorted = [...shifts].sort((a, b) => a - b);
            delay = sorted[Math.floor(sorted.length / 2)];
            info.delaySource = `local speech calibration median, range ${sorted[0]} to ${sorted[sorted.length - 1]} ms`;
          }
        }
        const estimate = local ? undefined : estimateDelay(starts, onsets, candidates);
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
  if (!shifts) {
    for (const cue of cues) delay = Math.max(delay, -cue.from);
  }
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
  if (!delay && !shifts) return;
  let index = 0;
  const shifted = text.replace(/^[ \t]*\d{2,}:\d\d:\d\d[,.]\d{3}\s+-->\s+\d{2,}:\d\d:\d\d[,.]\d{3}/gm, () => {
    const shift = shifts?.[index] ?? delay;
    const endShift = endShifts?.[index] ?? shift;
    const cue = cues[index++];
    return timestamp(cue.from + shift) + ' --> ' + timestamp(cue.to + endShift);
  });
  if (index !== cues.length) throw new Error('Could not adjust all subtitle timestamps');
  writeFileSync(staged + '.shift', shifted, { flag: 'wx' });
  renameSync(staged + '.shift', staged);
}
