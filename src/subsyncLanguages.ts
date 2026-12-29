// Language identifiers from nekiklokan/subsync's data/languages.py at the pinned
// revision. The first code in each row is upstream's model/dictionary key;
// remaining codes include ISO 639-1 and ISO 639-2/T aliases.
import languages from './subsyncLanguageCodes.json';

const aliases = new Map<string, string>();
for (const row of languages) {
  const codes = row.split(' ');
  for (const code of codes) aliases.set(code, codes[0]);
}

export function getSubsyncLanguage(code: string): string | undefined {
  return aliases.get(code.trim().toLowerCase());
}
