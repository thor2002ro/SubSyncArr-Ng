import voskCatalog from './voskModels.json';
import whisperCatalog from './whisperModels.json';
import { AsyncLocalStorage } from 'async_hooks';
import { DEFAULT_ENGINES, getEnabledEngines } from './config';
import { getSubsyncLanguage } from './subsyncLanguages';

export const TRANSLATION_LANGUAGES = [
  'ar',
  'bg',
  'cs',
  'da',
  'de',
  'el',
  'en',
  'es',
  'et',
  'fi',
  'fr',
  'hu',
  'id',
  'it',
  'ja',
  'ko',
  'lt',
  'lv',
  'nl',
  'pl',
  'pt',
  'ro',
  'ru',
  'sk',
  'sl',
  'sv',
  'tr',
  'uk',
];

export function translationProviders(): string[] {
  return process.env.DEEPL_AUTH_KEY?.trim() ? ['google', 'deepl'] : ['google'];
}

export const voskModels = Object.entries(voskCatalog.models).map(([name, { language, size }]) => ({
  name,
  language,
  size,
}));
export function defaultVoskModel() {
  return process.env.SUBSYNC_VOSK_MODEL || 'auto';
}
export const whisperModels = Object.entries(whisperCatalog.models).map(([name, model]) => ({ name, size: model.size }));
export function speechBackend(value: Tuning['speechEngine']) {
  return String(value ?? (process.env.SUBSYNC_SPEECH_ENGINE || 'sphinx'));
}
export function defaultWhisperModel() {
  return process.env.SUBSYNC_WHISPER_MODEL || whisperCatalog.default;
}

export const RUN_FIELDS = {
  repairs: [
    ['repairEmpty', 'Remove empty and formatting-only cues (default Yes)', 'boolean'],
    ['repairFormat', 'Fix timestamps, numbering and missing separators (default Yes)', 'boolean'],
    ['repairInvisible', 'Clean invisible characters (default Yes)', 'boolean'],
  ],
  general: [
    ['calibrate', 'Auto-calibrate from speech when delay is blank (default No for Whisper, Yes otherwise)', 'boolean'],
    ['retry', 'Retry engines paused after failures', 'boolean'],
    ['fallback', 'Try engines in order until one succeeds', 'boolean'],
    ['autoAudio', 'Match audio to subtitle language', 'boolean'],
    ['maxShift', 'Quality check · maximum shift in seconds (default 120)', 'integer', 1, 86400],
    ['force', 'Force run (replace existing outputs)', 'boolean'],
    ['concurrency', 'Concurrent files', 'integer', 1, 32],
    ['timeout', 'Engine timeout (seconds)', 'integer', 1, 86400],
  ],
  ffsubsync: [
    ['ffsubsyncDelay', 'Delay in ms (+ later, fallback 0)', 'integer', -5000, 5000],
    ['ffMaxOffset', 'Maximum offset (seconds)', 'number', 0, 86400],
    ['ffGss', 'Golden-section search', 'boolean'],
  ],
  autosubsync: [
    ['autosubsyncDelay', 'Delay in ms (+ later, fallback 0)', 'integer', -5000, 5000],
    ['autoJobs', 'Workers', 'integer', 1, 32],
    ['autoMaxShift', 'Maximum shift (seconds)', 'number', 0, 86400],
    ['autoSkipForced', 'Skip forced subtitles', 'boolean'],
  ],
  alass: [
    ['alassDelay', 'Delay in ms (+ later, fallback 0)', 'integer', -5000, 5000],
    ['alassSplitPenalty', 'Split penalty', 'number', 0, 1000],
    ['alassNoSplit', 'Disable splitting', 'boolean'],
  ],
  subsync: [
    ['whisperDelay', 'Whisper Delay in ms (+ later, default 0)', 'integer', -5000, 5000],
    ['voskDelay', 'Vosk Delay in ms (+ later, fallback 0)', 'integer', -5000, 5000],
    ['sphinxDelay', 'PocketSphinx Delay in ms (+ later, fallback 0)', 'integer', -5000, 5000],
    ['minCorrelation', 'Minimum correlation (default 0.90)', 'number', 0, 1],
    ['minPoints', 'Minimum matching points (default 3)', 'integer', 0, 1000000],
    ['subJobs', 'Workers', 'integer', 1, 32],
    ['refStream', 'Reference stream (1-based)', 'integer', 1, 65535],
    ['refLanguage', 'Reference language', 'language'],
    ['subtitleLanguage', 'Subtitle language', 'language'],
    ['speechEngine', 'Speech engine', 'speech'],
    ['voskModel', 'Vosk model (Vosk only)', 'voskModel'],
    ['whisperModel', 'Whisper model (Whisper only)', 'whisperModel'],
    ['translateTo', 'Translate to', 'translationLanguage'],
    ['translateProvider', 'Translation provider', 'translationProvider'],
  ],
} as const;

type Field = (typeof RUN_FIELDS)[keyof typeof RUN_FIELDS][number][0];
type Tuning = Partial<Record<Field, number | string | boolean>>;
export interface Attempt {
  engine: string;
  settings: Tuning;
}
export type RunSettings = Tuning & { mode?: 'health' | 'repair'; engines?: string[]; attempts?: Attempt[] };
export const MAX_ATTEMPTS = 16;
export const ATTEMPT_FIELDS = Object.fromEntries(
  DEFAULT_ENGINES.map((engine) => [
    engine,
    [
      'timeout',
      'autoAudio',
      'maxShift',
      'calibrate',
      ...RUN_FIELDS[engine].map(([key]) => key).filter((key) => key !== 'translateTo'),
    ],
  ]),
);

export function enginesForRun(run: RunSettings) {
  return run.attempts ? [...new Set(run.attempts.map((step) => step.engine))] : (run.engines ?? getEnabledEngines());
}

export function attemptSettings(run: RunSettings, step: Attempt): Tuning {
  const values = { ...run, ...step.settings };
  if (step.engine === 'subsync') {
    values.speechEngine = speechBackend(values.speechEngine);
    if (values.speechEngine === 'whisper') values.whisperModel ??= defaultWhisperModel();
    else delete values.whisperModel;
    if (values.speechEngine === 'vosk') values.voskModel ??= defaultVoskModel();
    else delete values.voskModel;
  }
  return Object.fromEntries(
    ATTEMPT_FIELDS[step.engine]
      .filter((key) => values[key as Field] !== undefined)
      .map((key) => [key, values[key as Field]]),
  );
}

function parseAttempt(value: unknown): Attempt {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => key !== 'engine' && key !== 'settings')
  )
    throw new Error('Invalid retry attempt');
  const { engine, settings = {} } = value as { engine: string; settings?: unknown };
  if (typeof engine !== 'string' || !DEFAULT_ENGINES.some((name) => name === engine))
    throw new Error('Invalid retry engine');
  if (
    !settings ||
    typeof settings !== 'object' ||
    Array.isArray(settings) ||
    Object.keys(settings).some((key) => !ATTEMPT_FIELDS[engine].includes(key))
  )
    throw new Error(`Invalid attempt settings for ${engine}`);
  return { engine, settings: parseRunSettings(settings) };
}
const current = new AsyncLocalStorage<RunSettings & { signal?: AbortSignal }>();
export function currentSignal() {
  return current.getStore()?.signal;
}

export function runSetting<K extends Field>(name: K): RunSettings[K] {
  return current.getStore()?.[name];
}

export function withRunSettings<T>(settings: RunSettings, work: () => T, signal?: AbortSignal): T {
  return current.run({ ...settings, signal }, work);
}

export function parseRunSettings(input: unknown): RunSettings {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid run settings');
  const settings: RunSettings = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'mode' && (value === 'health' || value === 'repair')) {
      settings.mode = value;
      continue;
    }
    if (key === 'attempts') {
      if (!Array.isArray(value) || !value.length || value.length > MAX_ATTEMPTS)
        throw new Error(`Choose 1 to ${MAX_ATTEMPTS} retry attempts`);
      settings.attempts = value.map(parseAttempt);
      continue;
    }
    if (key === 'engines') {
      if (
        !Array.isArray(value) ||
        !value.length ||
        new Set(value).size !== value.length ||
        !value.every((name) => DEFAULT_ENGINES.some((engine) => engine === name))
      ) {
        throw new Error('Select at least one valid engine');
      }
      settings.engines = value;
      continue;
    }

    const field = Object.values(RUN_FIELDS)
      .flat()
      .find(([name]) => name === key);
    if (!field) throw new Error(`Unknown run setting: ${key}`);
    const [name, title, type, min, max] = field;
    if (
      (type === 'boolean' && typeof value === 'boolean') ||
      (type === 'voskModel' && (value === 'auto' || voskModels.some((model) => model.name === value))) ||
      (type === 'whisperModel' && typeof value === 'string' && whisperModels.some((model) => model.name === value)) ||
      (type === 'speech' && ['sphinx', 'vosk', 'whisper'].includes(value)) ||
      (type === 'translationLanguage' && typeof value === 'string' && TRANSLATION_LANGUAGES.includes(value)) ||
      (type === 'translationProvider' && typeof value === 'string' && translationProviders().includes(value)) ||
      (type === 'language' && typeof value === 'string' && value.length <= 32 && getSubsyncLanguage(value)) ||
      ((type === 'number' || type === 'integer') &&
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= min! &&
        value <= max! &&
        (type !== 'integer' || Number.isInteger(value)))
    ) {
      settings[name] = value;
    } else {
      throw new Error(`Invalid value for ${title}`);
    }
  }
  if (settings.mode && settings.attempts) throw new Error('Retry attempts require synchronization');
  if (settings.attempts) {
    settings.engines = enginesForRun(settings);
    settings.fallback = true;
  }
  return settings;
}
