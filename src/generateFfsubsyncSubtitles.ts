import { runSetting } from './runSettings';
import { join } from 'path';
import { buildOutputPath, ProcessingResult } from './helpers';
import { getSuffixConfig } from './config';
import { runSyncEngine } from './runSyncEngine';

export async function generateFfsubsyncSubtitles(
  srtPath: string,
  videoPath: string,
  onLog?: (chunk: string) => void,
): Promise<ProcessingResult> {
  const offset = runSetting('ffMaxOffset');
  const outputPath = buildOutputPath(srtPath, getSuffixConfig().ffsubsync);
  return runSyncEngine(
    srtPath,
    outputPath,
    onLog,
    (inputPath, staged, audio) => ({
      file: process.env.FFSUBSYNC_PYTHON || '/opt/ffsubsync/bin/python',
      args: [
        join(__dirname, 'ffsubsyncBridge.py'),
        audio ?? videoPath,
        '-i',
        inputPath,
        '-o',
        staged,
        ...(offset === undefined ? [] : ['--max-offset-seconds', String(offset)]),
        ...(runSetting('ffGss') ? ['--gss'] : []),
      ],
    }),
    videoPath,
    'ffsubsync',
  );
}
