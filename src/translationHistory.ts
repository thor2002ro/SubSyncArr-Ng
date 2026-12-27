import { computeSrtFingerprint } from './fingerprint';
import { buildOutputPath, isNonEmptyFile } from './helpers';

export interface TranslationRecord {
  synced: string;
  retry: boolean;
  translated: string | null;
  pending: { source: string; video: string } | null;
}

export interface TranslationHistory {
  getTranslation(path: string): TranslationRecord | undefined;
  saveTranslation(path: string, record: TranslationRecord): void;
}

// Direct engine callers without the server's SQLite state.
const records = new Map<string, TranslationRecord>();
export const standaloneHistory: TranslationHistory = {
  getTranslation: (path) => records.get(path),
  saveTranslation: (path, record) => records.set(path, record),
};

export function translationPath(input: string, suffix: string, target: string): string {
  return `${buildOutputPath(input, suffix).slice(0, -4)}.${target}.srt`;
}

export async function translationCurrent(
  output: string,
  destination: string,
  history: TranslationHistory,
): Promise<boolean> {
  if (!isNonEmptyFile(output) || !isNonEmptyFile(destination)) return false;
  const previous = history.getTranslation(destination);
  // Preserve untracked files unless an explicit force run takes ownership.
  if (!previous) return true;
  return !previous.retry && !previous.pending && previous.synced === (await computeSrtFingerprint(output));
}
