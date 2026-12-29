import { runSetting } from './runSettings';
import { buildOutputPath, ProcessingResult } from './helpers';
import { getSuffixConfig } from './config';
import { runSyncEngine } from './runSyncEngine';

export function isForcedSubtitle(filePath: string): boolean {
  return /\.forced\.srt$/i.test(filePath) || /[-._]forced[-._]/i.test(filePath);
}

export async function generateAutosubsyncSubtitles(
  srtPath: string,
  videoPath: string,
  onLog?: (chunk: string) => void,
): Promise<ProcessingResult> {
  const maxShift = runSetting('autoMaxShift') ?? process.env.AUTOSUBSYNC_MAX_SHIFT_SECS;
  if (isForcedSubtitle(srtPath) && (runSetting('autoSkipForced') ?? process.env.AUTOSUBSYNC_SKIP_FORCED !== 'false')) {
    return {
      success: true,
      message: 'Skipped: autosubsync does not support forced subtitles (sparse dialogue)',
      skipped: true,
      unsupported: true,
    };
  }
  const outputPath = buildOutputPath(srtPath, getSuffixConfig().autosubsync);
  return runSyncEngine(
    srtPath,
    outputPath,
    onLog,
    (inputPath, staged, audio) => ({
      file: 'autosubsync',
      args: [
        '--parallelism',
        String(runSetting('autoJobs') ?? (process.env.AUTOSUBSYNC_PARALLELISM || '1')),
        ...(maxShift !== undefined && maxShift !== '' ? ['--max_shift_secs', String(maxShift)] : []),
        audio ?? videoPath,
        inputPath,
        staged,
      ],
    }),
    videoPath,
    'autosubsync',
  );
}
