import { AsyncLocalStorage } from 'async_hooks';
import { DEFAULT_ENGINES } from './config';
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

export const RUN_FIELDS = {
  general: [
    ['force', 'Force run (replace existing outputs)', 'boolean'],
    ['concurrency', 'Concurrent files', 'integer', 1, 32],
    ['timeout', 'Engine timeout (seconds)', 'integer', 1, 86400],
  ],
  ffsubsync: [
    ['ffMaxOffset', 'Maximum offset (seconds)', 'number', 0, 86400],
    ['ffGss', 'Golden-section search', 'boolean'],
  ],
  autosubsync: [
    ['autoJobs', 'Workers', 'integer', 1, 32],
    ['autoMaxShift', 'Maximum shift (seconds)', 'number', 0, 86400],
    ['autoSkipForced', 'Skip forced subtitles', 'boolean'],
  ],
  alass: [
    ['alassSplitPenalty', 'Split penalty', 'number', 0, 1000],
    ['alassNoSplit', 'Disable splitting', 'boolean'],
  ],
  subsync: [
    ['subJobs', 'Workers', 'integer', 1, 32],
    ['refStream', 'Reference stream (1-based)', 'integer', 1, 65535],
    ['refLanguage', 'Reference language', 'language'],
    ['subtitleLanguage', 'Subtitle language', 'language'],
    ['speechEngine', 'Speech engine', 'speech'],
    ['translateTo', 'Translate to', 'translationLanguage'],
    ['translateProvider', 'Translation provider', 'translationProvider'],
  ],
} as const;

type Field = (typeof RUN_FIELDS)[keyof typeof RUN_FIELDS][number][0];
export type RunSettings = Partial<Record<Field, number | string | boolean>> & { engines?: string[] };
const current = new AsyncLocalStorage<RunSettings>();

export function runSetting<K extends Field>(name: K): RunSettings[K] {
  return current.getStore()?.[name];
}

export function withRunSettings<T>(settings: RunSettings, work: () => T): T {
  return current.run(settings, work);
}

export function parseRunSettings(input: unknown): RunSettings {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid run settings');
  const settings: RunSettings = {};
  for (const [key, value] of Object.entries(input)) {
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
  return settings;
}
