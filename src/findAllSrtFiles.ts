import { standaloneHistory, translationCurrent, translationPath } from './translationHistory';
import { readdir, stat } from 'fs/promises';
import { basename, extname, join } from 'path';
import { getEnabledEngines, getSuffixConfig, ScanConfig, validateOutputSuffixes } from './config';
import { buildOutputPath, isNonEmptyFile } from './helpers';

function isAlreadySynced(srtPath: string, engines: string[], autoSkipForced: unknown): boolean {
  const suffixConfig = getSuffixConfig();
  const isForced = /\.forced\.srt$/i.test(srtPath) || /[-._]forced[-._]/i.test(srtPath);
  const skipForcedAutosubsync = autoSkipForced ?? process.env.AUTOSUBSYNC_SKIP_FORCED !== 'false';

  return engines.every((engine) => {
    if (engine === 'autosubsync' && isForced && skipForcedAutosubsync) {
      return true;
    }
    const suffix = suffixConfig[engine as keyof typeof suffixConfig] || engine;
    const outputPath = buildOutputPath(srtPath, suffix);
    return isNonEmptyFile(outputPath);
  });
}

function matchesLanguageFilter(fileName: string, languages: string[]): boolean {
  if (languages.length === 0) return true;

  // Extract language tag from filename like "movie.en.srt" or "movie.eng.srt"
  const parts = basename(fileName, '.srt').split('.');
  if (parts.length < 2) return false;

  const langTag = parts[parts.length - 1].toLowerCase();
  return languages.some((lang) => lang.toLowerCase() === langTag);
}

export function sourceSubtitleFilter(engines = getEnabledEngines()) {
  const suffixConfig = getSuffixConfig();
  // Standard output markers remain recognizable after changing engines.
  // An inactive custom suffix might be a source language tag (e.g. eng).
  const syncedSuffixes = [
    ...Object.keys(suffixConfig),
    ...engines.map((engine) => suffixConfig[engine as keyof typeof suffixConfig] || engine),
  ].map((suffix) => `.${suffix}.`);

  return (name: string) =>
    extname(name).toLowerCase() === '.srt' &&
    !/\.repaired\.srt$/i.test(name) &&
    !syncedSuffixes.some((suffix) => name.includes(suffix));
}

export interface ScanResult {
  files: string[];
  skippedCount: number;
  skippedFiles: string[];
  scanErrors?: { path: string; message: string }[];
}

export async function findAllSrtFiles(
  config: ScanConfig,
  engines = getEnabledEngines(),
  translateTo?: string,
  force = false,
  history = standaloneHistory,
  autoSkipForced?: unknown,
  allLanguages = false,
): Promise<ScanResult> {
  validateOutputSuffixes(engines, translateTo);
  const languages =
    (!allLanguages &&
      process.env.SYNC_LANGUAGES?.split(',')
        .map((l) => l.trim())
        .filter(Boolean)) ||
    [];
  const scanErrors: NonNullable<ScanResult['scanErrors']> = [];
  function report(path: string, error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const message =
      code === 'EACCES' || code === 'EPERM'
        ? `Cannot scan ${path}: permission denied (${code}). Continuing with other paths. Check PUID/PGID and directory access, or add this path to EXCLUDE_PATHS.`
        : `Cannot scan ${path}: ${String(error)}`;
    console.warn(message);
    scanErrors.push({ path, message });
  }
  const files: string[] = [];
  const skippedFiles: string[] = [];
  let skippedCount = 0;

  if (languages.length > 0) {
    console.log(`${new Date().toLocaleString()} Language filter active: ${languages.join(', ')}`);
  }

  const isSource = sourceSubtitleFilter(engines);
  const seen = new Set<string>();
  async function add(path: string) {
    if (seen.has(path) || !isSource(basename(path))) return;
    seen.add(path);
    if (!force && isAlreadySynced(path, engines, autoSkipForced)) {
      if (translateTo && engines.includes('subsync')) {
        const suffix = getSuffixConfig().subsync;
        if (
          !(await translationCurrent(
            buildOutputPath(path, suffix),
            translationPath(path, suffix, translateTo),
            history,
          ))
        ) {
          files.push(path);
          return;
        }
      }
      skippedCount++;
      skippedFiles.push(path);
    } else {
      files.push(path);
    }
  }

  async function scan(directory: string): Promise<void> {
    // Check if this directory should be excluded
    if (config.excludePaths.some((excludePath) => directory.startsWith(excludePath))) {
      return;
    }

    const entries = await readdir(directory, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = join(directory, entry.name);

      try {
        if (entry.isDirectory()) {
          if (!/^\.subsync-(?:orphan-)?[a-z0-9]{6}$/i.test(entry.name)) await scan(fullPath);
        } else if (entry.isFile() && matchesLanguageFilter(entry.name, languages)) {
          await add(fullPath);
        }
      } catch (error) {
        report(fullPath, error);
      }
    }
  }

  // Scan all included paths
  for (const includePath of config.includePaths) {
    if (config.excludePaths.some((exclude) => includePath.startsWith(exclude))) continue;
    try {
      if ((await stat(includePath)).isFile()) await add(includePath);
      else await scan(includePath);
    } catch (error) {
      report(includePath, error);
    }
  }

  if (skippedCount > 0) {
    console.log(`${new Date().toLocaleString()} Skipped ${skippedCount} already-synced SRT files`);
  }

  return { files, skippedCount, skippedFiles, scanErrors };
}
