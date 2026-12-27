import { execFile } from 'child_process';
import { promisify } from 'util';
import { basename } from 'path';
import { currentSignal, runSetting } from './runSettings';
import { getSubsyncLanguage } from './subsyncLanguages';

const probe = promisify(execFile);

export function subtitleLanguage(path: string) {
  const tag = basename(path).match(/\.([a-z]{2,3})(?:\.(?:forced|sdh|cc|hi))*\.srt$/i)?.[1];
  return tag && getSubsyncLanguage(tag);
}

interface Stream {
  index: number;
  codec_type: string;
  tags?: { language?: string };
  disposition?: { default?: number; comment?: number };
}

export async function selectAudio(video: string, preferred: string | undefined, timeout: number, explicit?: string) {
  const { stdout } = await probe(
    process.env.SUBSYNC_FFPROBE_PATH || '/usr/bin/ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'a',
      '-show_entries',
      'stream=index,codec_type:stream_tags=language:stream_disposition=default,comment',
      '-of',
      'json',
      video,
    ],
    { timeout: Math.min(timeout, 30000), signal: currentSignal() },
  );
  const audio: Stream[] = JSON.parse(stdout).streams?.filter((s: Stream) => s.codec_type === 'audio') ?? [];
  const language = (s: Stream) => s.tags?.language && getSubsyncLanguage(s.tags.language);
  const matching = preferred ? audio.filter((s) => language(s) === preferred) : [];
  const selected = explicit
    ? audio.find((s) => s.index === Number(explicit) - 1)
    : (matching.find((s) => s.disposition?.default && !s.disposition.comment) ??
      matching.find((s) => !s.disposition?.comment) ??
      matching[0] ??
      audio[0]);
  if (!selected) throw new Error('Selected reference stream is not audio or no audio stream was found');
  return { index: selected.index, language: language(selected), isolate: audio.length > 1 && matching.length > 0 };
}

export function preferredAudio(path: string) {
  const configured = runSetting('subtitleLanguage');
  return configured ? getSubsyncLanguage(String(configured)) : subtitleLanguage(path);
}
