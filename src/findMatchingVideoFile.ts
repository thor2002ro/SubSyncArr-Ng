import { readdirSync, statSync } from 'fs';
import { basename, dirname, join, extname } from 'path';

type VideoExtension = '.mkv' | '.mp4' | '.avi' | '.mov' | '.ts' | '.m4v' | '.webm' | '.wmv' | '.flv';
const VIDEO_EXTENSIONS: VideoExtension[] = ['.mkv', '.mp4', '.avi', '.mov', '.ts', '.m4v', '.webm', '.wmv', '.flv'];

export function findMatchingVideoFile(srtPath: string): string | null {
  const directory = dirname(srtPath);
  const srtBaseName = basename(srtPath, extname(srtPath));

  const files = readdirSync(directory);
  const videos = new Map<string, string>();
  for (const file of files) {
    const ext = extname(file);
    const lowerExt = ext.toLowerCase() as VideoExtension;
    if (!VIDEO_EXTENSIONS.includes(lowerExt)) continue;
    const key = basename(file, ext) + lowerExt;
    if (!videos.has(key) || ext === lowerExt) videos.set(key, file);
  }

  const tags = srtBaseName.split('.');
  while (tags.length) {
    const base = tags.join('.');
    for (const ext of VIDEO_EXTENSIONS) {
      const file = videos.get(base + ext);
      if (file && statSync(join(directory, file), { throwIfNoEntry: false })?.isFile()) {
        return join(directory, file);
      }
    }
    tags.pop();
  }

  // 3. Fallback: Episode number matching (e.g. S00E20 vs 00x20, S01E05 vs 1x05)
  const episodeRegex = /(?:[sS]([0-9]{1,2})[eE]([0-9]{1,3})|(?:\b|^)([0-9]{1,2})[xX]([0-9]{1,3})\b)/;
  const match = srtBaseName.match(episodeRegex);
  if (match) {
    const season = parseInt(match[1] || match[3], 10);
    const episode = parseInt(match[2] || match[4], 10);

    for (const file of files) {
      const ext = extname(file).toLowerCase() as VideoExtension;
      if (VIDEO_EXTENSIONS.includes(ext)) {
        const fileMatch = file.match(episodeRegex);
        if (fileMatch) {
          const fileSeason = parseInt(fileMatch[1] || fileMatch[3], 10);
          const fileEpisode = parseInt(fileMatch[2] || fileMatch[4], 10);
          if (
            fileSeason === season &&
            fileEpisode === episode &&
            statSync(join(directory, file), { throwIfNoEntry: false })?.isFile()
          ) {
            return join(directory, file);
          }
        }
      }
    }
  }

  return null;
}
