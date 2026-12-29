import { runSetting } from './runSettings';
import { buildOutputPath, ProcessingResult } from './helpers';
import { getSuffixConfig, getAlassExtraArgs } from './config';
import { parseCliArguments } from './cliArguments';
import { runSyncEngine } from './runSyncEngine';

export async function generateAlassSubtitles(
  srtPath: string,
  videoPath: string,
  onLog?: (chunk: string) => void,
): Promise<ProcessingResult> {
  const outputPath = buildOutputPath(srtPath, getSuffixConfig().alass);
  return runSyncEngine(
    srtPath,
    outputPath,
    onLog,
    (inputPath, staged, audio) => {
      const penalty = runSetting('alassSplitPenalty');
      const noSplit = runSetting('alassNoSplit');
      const configured = parseCliArguments(getAlassExtraArgs());
      const penaltyOption = /^(--split-penalty|-p)$/;
      const args = configured.filter(
        (arg, index) =>
          (noSplit === undefined || !['--no-split', '-l'].includes(arg)) &&
          (penalty === undefined ||
            (!/^(--split-penalty(?:=|$)|-p(?:[=0-9.]|$))/.test(arg) &&
              !penaltyOption.test(configured[index - 1] || ''))),
      );
      if (penalty !== undefined) args.push('--split-penalty', String(penalty));
      if (noSplit) args.push('--no-split');
      return { file: 'alass', args: [audio ?? videoPath, inputPath, staged, ...args] };
    },
    videoPath,
    'alass',
  );
}
