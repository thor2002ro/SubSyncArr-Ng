import { readdirSync, statSync } from 'fs';
import { basename, dirname, join, extname } from 'path';

const videoExtensions = new Set(['.mkv', '.mp4', '.avi', '.mov', '.ts', '.m4v', '.webm', '.wmv', '.flv']);
type VideoIndex = Map<string, string[]>;
export type VideoCache = Map<string, VideoIndex>;

const episodePattern = /(?:s(\d{1,2})e(\d{1,3})(?!\d)|(?<![a-z0-9])(\d{1,2})x(\d{1,3})(?![a-z0-9]))/i;

function seriesName(name: string): string {
  return name
    .split(episodePattern, 1)[0]
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function episodeKey(name: string): string | undefined {
  const match = episodePattern.exec(name);
  if (match) return `episode:${Number(match[1] || match[3])}x${Number(match[2] || match[4])}`;
}

function indexVideos(directory: string): VideoIndex {
  const index: VideoIndex = new Map();
  for (const file of readdirSync(directory)) {
    const ext = extname(file);
    if (!videoExtensions.has(ext.toLowerCase())) continue;
    const base = basename(file, ext).toLowerCase();
    for (const key of [`name:${base}`, episodeKey(base)]) {
      if (!key) continue;
      const matches = index.get(key) ?? [];
      matches.push(join(directory, file));
      index.set(key, matches);
    }
  }
  return index;
}

export function findMatchingVideoFile(srtPath: string, cache?: VideoCache): string | null {
  const directory = dirname(srtPath);
  const index = cache?.get(directory) ?? indexVideos(directory);
  cache?.set(directory, index);
  const base = basename(srtPath, extname(srtPath)).toLowerCase();
  const episode = episodeKey(base);
  const tags = base.split('.');
  let matches: string[] | undefined;
  while (tags.length) {
    const stem = tags.join('.');
    if (episode && episodeKey(stem) !== episode) break;
    matches = index.get(`name:${stem}`);
    if (matches) break;
    tags.pop();
  }
  if (!matches && episode) {
    matches = index.get(episode);
    const series = seriesName(base);
    if (matches && series) {
      const sameSeries = matches.filter((path) => seriesName(basename(path)) === series);
      if (sameSeries.length) matches = sameSeries;
      else if (matches.some((path) => seriesName(basename(path)))) {
        throw new Error(`Episode matches a different series: ${matches.join(', ')}`);
      }
    }
  }
  if (!matches) return null;
  if (matches.length > 1) throw new Error(`Ambiguous video match: ${matches.join(', ')}`);
  if (!statSync(matches[0]).isFile()) throw new Error(`Not a video file: ${matches[0]}`);
  return matches[0];
}
