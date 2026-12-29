import { subtitleLanguage } from './audioTrack';
import { runSetting } from './runSettings';

export interface Finding {
  kind: string;
  count: number;
  cues: string[];
}

export interface Diagnostics {
  repairs?: Finding[];
  warnings?: Finding[];
  cues?: number;
  language?: string;
  tagged?: string;
  encoding?: string;
  correlation?: number;
  points?: number;
  confidence?: string;
  offsetMs?: number;
  delayMs?: number;
  delaySource?: string;
  residualBeforeMs?: number;
  residualAfterMs?: number;
  onsetMatches?: number;
  maxShiftMs?: number;
  driftMs?: number;
}

export class SubtitleInputError extends Error {}

const timestamp = /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})$/;
const separator = /\r?\n(?:[ \t]*\r?\n)+/;

function milliseconds(value: string) {
  const match = timestamp.exec(value);
  if (!match) return NaN;
  const [, hours, minutes, seconds, fraction] = match.map(Number);
  const ms = ((hours * 60 + minutes) * 60 + seconds) * 1000 + fraction;
  return Number.isSafeInteger(ms) ? ms : NaN;
}

function visibleText(content: string) {
  return content
    .replace(/<\/?(?:b|i|u|s|font|span|br)(?:\s[^>]*)?\s*\/?>|\{\\[^}]*\}|&nbsp;/gi, '')
    .replace(/[\u200b\ufeff\u2060\u00ad\u200c-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
}

function readCue(cue: string, index: number, path: string, mode: 'input' | 'validation', original = cue) {
  const [number, timing = '', ...text] = cue.split(/\r?\n/);
  const [start, end, extra] = timing.trim().split(/\s+-->\s+/);
  const from = milliseconds(start);
  const to = milliseconds(end);
  const content = text.join('\n').trim();
  function invalid(reason: string): never {
    const excerpt = original.slice(0, 180).replace(/\s+/g, ' ');
    const CueError = mode === 'input' ? SubtitleInputError : Error;
    throw new CueError(
      `Invalid SRT cue ${original.split('\n')[0].trim().match(/^\d+$/)?.[0] ?? index + 1} in ${path}: ${reason} · ${excerpt}`,
    );
  }
  if (!/^\d+$/.test(number.trim())) invalid('missing or invalid cue number');
  if (cue.includes('\0')) invalid('unexpected NUL character');
  if (extra !== undefined || !Number.isFinite(from) || !Number.isFinite(to)) invalid('invalid timestamp');
  if (from >= to) invalid('end must be after start');
  if (text.some((line) => /^\s*\d+:\d+:\d+.*-->/.test(line))) invalid('missing cue separator');
  if (mode === 'validation' && !visibleText(content)) invalid('missing subtitle text');
  return { from, to, content, number: number.trim(), timing };
}

export function validatedTimings(source: string, path: string) {
  return source
    .trim()
    .split(separator)
    .map((cue, index) => {
      const { from, to } = readCue(cue, index, path, 'validation');
      return { from, to };
    });
}

// Score distinct common words as well as frequency. Short or mixed samples are inconclusive.
const profiles: Record<string, string> = {
  eng: 'the and you are what this that with have for not your was they from how know just here would',
  rum: 'și şi să nu este sunt pentru care mai din asta lui fost când cândva cum aici ai ce vreau că dar',
  fre: 'le les des vous une pour est dans pas avec cette que suis nous mais avez quoi comme',
  spa: 'los las que una por para con esto pero como está más del qué eres tengo cuando aquí',
  ger: 'ich und die das nicht ist du wir sie mit auf für ein eine dass was habe sind',
  ita: 'che una sono per non con come questo della gli hai più mio cosa anche bene quando',
  por: 'não que uma para com você está isso mas por eu ele ela tenho mais aqui muito',
  dut: 'het een van dat niet zijn wij voor met deze maar wat jij mijn ook ik aan',
  pol: 'się nie jest jak czy mnie dla ale że co tak już tylko tutaj tego sobie',
  rus: 'что это как меня для мне нет так хорошо тебя они была его здесь уже тебе да',
  tur: 'bir bu için ben ne çok ama gibi değil sen var yok daha ile sana benim şimdi',
};
function detectLanguage(text: string) {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length < 24) return;
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  const scores = Object.entries(profiles)
    .map(([code, profile]) => {
      const hits = profile.split(' ').filter((word) => counts.has(word));
      return { code, distinct: hits.length, score: hits.reduce((n, word) => n + Math.min(5, counts.get(word)!), 0) };
    })
    .sort((a, b) => b.score - a.score);
  const [first, second] = scores;
  if (first.distinct >= 5 && first.score >= 8 && first.score >= second.score * 1.6) return first.code;
}

function normalizeTime(value: string) {
  const match = /^(\d+):([0-5]?\d):([0-5]?\d)(?:[.,](\d{1,3}))?$/.exec(value);
  if (!match) return value;
  return (
    match
      .slice(1, 4)
      .map((n) => n.padStart(2, '0'))
      .join(':') +
    ',' +
    (match[4] ?? '').padEnd(3, '0')
  );
}

export function analyzeSubtitle(source: string, path: string, info: Diagnostics) {
  const repairs: Finding[] = (info.repairs = []);
  const warnings: Finding[] = (info.warnings = []);
  function note(list: Finding[], kind: string, number: string) {
    let entry = list.find((item) => item.kind === kind);
    if (!entry) {
      entry = { kind, count: 0, cues: [] };
      list.push(entry);
    }
    entry.count++;
    if (entry.cues.length < 20) entry.cues.push(number.slice(0, 16));
  }
  const empty = runSetting('repairEmpty') !== false;
  const format = runSetting('repairFormat') !== false;
  const clean = runSetting('repairInvisible') !== false;
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  let normalized = source.replace(/\r\n?/g, '\n');
  if (format && /\r(?!\n)/.test(source)) note(repairs, 'Line endings', '1');
  if (format)
    normalized = normalized.replace(
      /(\S[ \t]*)\n([ \t]*\d+[ \t]*)\n(?=[ \t]*\d+:\d+:\d+(?:[.,]\d+)?[ \t]*-{1,2}>)/g,
      (_, last, id) => {
        note(repairs, 'Missing separator', id.trim());
        return last + '\n\n' + id + '\n';
      },
    );
  const kept: string[] = [];
  const sample: string[] = [];
  const seen = new Set<string>();
  let last = -1,
    latestEnd = -1;
  for (const [index, block] of normalized.trim().split(separator).entries()) {
    let lines = block.split('\n');
    const id = lines[0].trim().match(/^\d+$/)?.[0] ?? String(index + 1);
    if (clean) {
      // Preserve joiners and bidirectional controls needed in multilingual dialogue.
      const stripped = block.replace(/[\u200b\ufeff\u2060\u00ad]/g, '');
      if (stripped !== block) note(repairs, 'Invisible characters', id);
      lines = stripped.split('\n');
    }
    if (format) {
      if (/^\s*\d+:\d+:\d+/.test(lines[0])) lines.unshift('');
      if (!lines[0].trim() || /^#?\d+[.)]?$/.test(lines[0].trim())) {
        if (lines[0].trim() !== String(index + 1)) note(repairs, 'Cue numbering', id);
        lines[0] = String(index + 1);
      }
      const timing = /^\s*([\d:,.]+)\s*-{1,2}>\s*([\d:,.]+)\s*$/.exec(lines[1] ?? '');
      if (timing) {
        const fixed = normalizeTime(timing[1]) + ' --> ' + normalizeTime(timing[2]);
        if (fixed !== lines[1]) note(repairs, 'Timestamp format', id);
        lines[1] = fixed;
      }
    }
    const cue = readCue(lines.join('\n'), index, path, 'input', block);
    const plain = visibleText(cue.content);
    if (!plain) {
      if (!empty) throw new SubtitleInputError(`Invalid SRT cue ${id} in ${path}: empty text · ${cue.timing}`);
      note(repairs, 'Empty cue', id);
      continue;
    }
    if (cue.from < last) note(warnings, 'Out of order', id);
    if (cue.from < latestEnd && cue.from >= last) note(warnings, 'Overlap', id);
    const key = cue.from + '|' + cue.to + '|' + plain;
    if (seen.has(key)) note(warnings, 'Duplicate', id);
    seen.add(key);
    last = cue.from;
    latestEnd = Math.max(latestEnd, cue.to);
    if (sample.length < 250) sample.push(plain);
    if (format) lines[0] = String(kept.length + 1);
    kept.push(lines.join(newline));
  }
  if (!kept.length) throw new SubtitleInputError('All SRT cues are empty. Original subtitle preserved.');
  info.cues = kept.length;
  info.tagged = subtitleLanguage(path);
  info.language = detectLanguage(sample.join(' '));
  if (info.language && info.tagged && info.tagged !== info.language)
    warnings.push({
      kind: `Possible language mismatch: tagged ${info.tagged}, detected ${info.language}`,
      count: 1,
      cues: [],
    });
  return repairs.length ? kept.join(newline + newline) + newline : source;
}

export function repairMessage(info: Diagnostics, path: string) {
  return (
    info.repairs
      ?.map(({ kind, count, cues }) => {
        const label =
          kind === 'Empty cue' ? `Removed ${count} empty SRT cue${count === 1 ? '' : 's'}` : `${kind}: ${count}`;
        return `${label} (${cues.join(', ')}${count > cues.length ? ', …' : ''})`;
      })
      .join(' · ') + ` · Temporary input. Original preserved: ${path}`
  );
}
