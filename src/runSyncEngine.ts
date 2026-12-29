import { Diagnostics, SubtitleInputError } from './subtitleAnalysis';
import { mkdtemp, rm } from 'fs/promises';
import { preferredAudio, selectAudio } from './audioTrack';
import { runSetting } from './runSettings';
import { adjustTiming, publishSubtitle } from './subtitleOutput';
import { resolve, dirname, join } from 'path';
import { execPromise, getTimeoutMs, remainingTimeout, isNonEmptyFile, ProcessingResult } from './helpers';
import { withUtf8Subtitle } from './subtitleEncoding';

interface EngineCommand {
  file: string;
  args: string[];
}

export async function runSyncEngine(
  srtPath: string,
  outputPath: string,
  onLog: ((chunk: string) => void) | undefined,
  makeCommand: (inputPath: string, staged: string, audio?: string) => EngineCommand,
  videoPath?: string,
  engine?: 'alass' | 'ffsubsync' | 'autosubsync',
): Promise<ProcessingResult> {
  if (!runSetting('force') && isNonEmptyFile(outputPath)) {
    return { success: true, message: `Skipping ${outputPath} - already processed`, skipped: true };
  }

  const deadline = Date.now() + getTimeoutMs();
  const diagnostics: Diagnostics = {};
  let tempDir: string | undefined;
  try {
    if (resolve(outputPath) === resolve(srtPath)) {
      throw new Error('Output path must differ from the source subtitle');
    }
    return await withUtf8Subtitle(
      srtPath,
      onLog,
      async (inputPath, repaired) => {
        tempDir = await mkdtemp(join(dirname(outputPath), '.subsync-'));
        const staged = join(tempDir, 'output.srt');
        let audio: string | undefined;
        let referenceStream: string | undefined;
        const preferred = runSetting('autoAudio') ? preferredAudio(srtPath) : undefined;
        if (videoPath) {
          const track = await selectAudio(videoPath, preferred, remainingTimeout(deadline), undefined, 'default').catch(
            (error) => {
              if (preferred) throw error;
              onLog?.('Audio probe unavailable. Skipping speech calibration.\n');
            },
          );
          if (track) referenceStream = String(track.index + 1);
          if (track?.isolate) {
            audio = join(tempDir, 'reference.mka');
            onLog?.(`Selected audio stream ${track.index + 1} (${track.language ?? 'unknown'})`);
            await execPromise('ffmpeg', remainingTimeout(deadline), onLog, [
              '-nostdin',
              '-v',
              'error',
              '-i',
              videoPath,
              '-map',
              `0:${track.index}`,
              // ffsubsync prefers embedded text over speech. Preserve it alongside the selected audio.
              ...(engine === 'ffsubsync' && track.subtitleStreams.length
                ? [...track.subtitleStreams.flatMap((index) => ['-map', `0:${index}`]), '-c:s', 'srt']
                : []),
              // Materialize the video timeline for engines that ignore audio timestamps.
              '-af',
              'aresample=async=1:first_pts=0',
              '-ac',
              '1',
              '-ar',
              '16000',
              '-c:a',
              'flac',
              audio,
            ]);
          }
        }
        const command = makeCommand(inputPath, staged, audio);
        console.log(`${new Date().toLocaleString()} Processing: ${command.file} ${JSON.stringify(command.args)}`);
        const { stdout, stderr } = await execPromise(command.file, remainingTimeout(deadline), onLog, command.args);
        if (!isNonEmptyFile(staged)) {
          throw Object.assign(new Error('Engine did not produce a non-empty subtitle file'), { stdout, stderr });
        }
        if (engine && videoPath)
          await adjustTiming(
            staged,
            referenceStream ? videoPath : undefined,
            engine,
            deadline,
            diagnostics,
            onLog,
            referenceStream,
          );
        if (!publishSubtitle(staged, outputPath, inputPath, deadline, { info: diagnostics })) {
          return { success: true, skipped: true, message: `Skipping ${outputPath} - already processed` };
        }
        return {
          success: true,
          repaired,
          diagnostics,
          message: `Successfully processed: ${outputPath}`,
          stdout: stdout || undefined,
          stderr: stderr || undefined,
        };
      },
      diagnostics,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const execError = error as { stdout?: string; stderr?: string };
    return {
      success: false,
      diagnostics,
      invalidInput: error instanceof SubtitleInputError,
      message: /SIGTERM|timed out/i.test(message)
        ? `Timeout: ${outputPath} took longer than allowed timeout`
        : `Error processing ${outputPath}: ${message}`,
      stdout: execError.stdout || undefined,
      stderr: execError.stderr || undefined,
    };
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(console.error);
  }
}
