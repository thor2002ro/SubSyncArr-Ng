import { mkdtemp, rm } from 'fs/promises';
import { runSetting } from './runSettings';
import { publishSubtitle } from './subtitleOutput';
import { resolve, dirname, join } from 'path';
import { execPromise, isNonEmptyFile, ProcessingResult } from './helpers';
import { withUtf8Subtitle } from './subtitleEncoding';

interface EngineCommand {
  file: string;
  args: string[];
}

export async function runSyncEngine(
  srtPath: string,
  outputPath: string,
  onLog: ((chunk: string) => void) | undefined,
  makeCommand: (inputPath: string, staged: string) => EngineCommand,
): Promise<ProcessingResult> {
  if (!runSetting('force') && isNonEmptyFile(outputPath)) {
    return { success: true, message: `Skipping ${outputPath} - already processed`, skipped: true };
  }

  let tempDir: string | undefined;
  try {
    if (resolve(outputPath) === resolve(srtPath)) {
      throw new Error('Output path must differ from the source subtitle');
    }
    tempDir = await mkdtemp(join(dirname(outputPath), '.subsync-'));
    const staged = join(tempDir, 'output.srt');
    return await withUtf8Subtitle(srtPath, onLog, async (inputPath) => {
      const command = makeCommand(inputPath, staged);
      console.log(`${new Date().toLocaleString()} Processing: ${command.file} ${JSON.stringify(command.args)}`);
      const { stdout, stderr } = await execPromise(command.file, undefined, onLog, command.args);
      if (!isNonEmptyFile(staged)) {
        throw Object.assign(new Error('Engine did not produce a non-empty subtitle file'), { stdout, stderr });
      }
      if (!publishSubtitle(staged, outputPath)) {
        return { success: true, skipped: true, message: `Skipping ${outputPath} - already processed` };
      }
      return {
        success: true,
        message: `Successfully processed: ${outputPath}`,
        stdout: stdout || undefined,
        stderr: stderr || undefined,
      };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const execError = error as { stdout?: string; stderr?: string };
    return {
      success: false,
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
