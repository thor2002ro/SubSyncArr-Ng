import { execFile } from 'child_process';
import { promisify } from 'util';
import { homedir } from 'os';
import { basename, join } from 'path';
import { currentSignal, runSetting } from './runSettings';
import { getSubsyncLanguage } from './subsyncLanguages';
import { remainingTimeout } from './helpers';

const runFile = promisify(execFile);

// Wait for close on cancellation, even when a stopped probe cannot handle SIGTERM.
async function probe(file: string, args: string[], timeout: number) {
  const signal = currentSignal();
  signal?.throwIfAborted();
  const task = runFile(file, args, { timeout, killSignal: 'SIGKILL', env: process.env });
  const cancel = () => task.child.kill('SIGKILL');
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await task;
  } finally {
    signal?.removeEventListener('abort', cancel);
    signal?.throwIfAborted();
  }
}

const validatedModels = new Map<string, string>();

export function subtitleLanguage(path: string) {
  const tag = basename(path).match(/\.([a-z]{2,3})(?:\.(?:forced|sdh|cc|hi))*\.srt$/i)?.[1];
  return tag && getSubsyncLanguage(tag);
}

interface Stream {
  index: number;
  codec_type: string;
  codec_name?: string;
  start_time?: string;
  tags?: { language?: string };
  disposition?: { default?: number; comment?: number };
}

export async function selectAudio(
  video: string,
  preferred: string | undefined,
  timeout: number,
  explicit?: string,
  fallback: 'first' | 'default' | 'supported' = 'supported',
  voskModel?: string,
) {
  const deadline = Date.now() + timeout;
  const { stdout } = await probe(
    process.env.SUBSYNC_FFPROBE_PATH || '/usr/bin/ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=start_time:stream=index,codec_type,codec_name,start_time:stream_tags=language:stream_disposition=default,comment',
      '-of',
      'json',
      video,
    ],
    Math.min(remainingTimeout(deadline), 30000),
  );
  const { streams, format } = JSON.parse(stdout);
  const all: Stream[] = streams ?? [];
  const audio = all.filter((s) => s.codec_type === 'audio');
  const dialogue = audio.filter((s) => !s.disposition?.comment);
  const candidates = dialogue.length ? dialogue : audio;
  const language = (s: Stream) => s.tags?.language && getSubsyncLanguage(s.tags.language);
  const priority = (stream: Stream) => {
    const lang = language(stream);
    if (preferred && lang === preferred) return stream.disposition?.default ? 0 : 1;
    if (fallback === 'supported' && !lang) return 4;
    return fallback !== 'first' && stream.disposition?.default ? 2 : 3;
  };
  const ordered = [...candidates].sort((a, b) => priority(a) - priority(b));
  let selected = explicit ? audio.find((s) => s.index === Number(explicit) - 1) : ordered[0];
  let modelFallback = false;
  if (voskModel && !explicit) {
    // A manual language override can correct a missing or incorrect track tag.
    const languages = new Set<string>();
    if (fallback === 'first' && preferred) languages.add(preferred);
    for (const stream of ordered) {
      const lang = language(stream);
      if (lang) languages.add(lang);
    }
    const bridge = join(__dirname, 'subsyncBridge.py');
    for (const lang of languages) {
      const { stdout } = await probe(
        'python3',
        [bridge, '--vosk-languages', join(homedir(), '.config/subsync/assets/speech'), voskModel, lang],
        remainingTimeout(deadline),
      );
      const models: Record<string, [string, string | null] | null> = JSON.parse(stdout);
      const custom = models[lang];
      if (custom === undefined) continue;
      if (custom) {
        const [path, signature] = custom;
        if (!signature || validatedModels.get(path) !== signature) {
          try {
            await probe('python3', [bridge, '--check-vosk-model', path], remainingTimeout(deadline));
          } catch (error) {
            if (currentSignal()?.aborted || (error as { killed?: boolean }).killed || Date.now() >= deadline)
              throw error;
            continue;
          }
          if (signature) validatedModels.set(path, signature);
        }
      }
      if (lang === preferred) break;
      const track = ordered.find((stream) => language(stream) === lang);
      if (!track) continue;
      selected = track;
      modelFallback = !!preferred;
      break;
    }
  }
  if (!selected) throw new Error('Selected reference stream is not audio or no audio stream was found');
  const offset = Number(selected.start_time) - Number(format?.start_time ?? 0);
  return {
    index: selected.index,
    modelFallback,
    subtitleStreams: all
      .filter(
        (s) =>
          s.codec_type === 'subtitle' &&
          ['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'sami', 'microdvd'].includes(s.codec_name ?? ''),
      )
      .map((s) => s.index),
    language: language(selected),
    isolate: audio.length > 1 || Math.abs(offset) >= 0.001,
  };
}

export function preferredAudio(path: string) {
  const configured = runSetting('subtitleLanguage');
  return configured ? getSubsyncLanguage(String(configured)) : subtitleLanguage(path);
}
