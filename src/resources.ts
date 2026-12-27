import { cpus, freemem, totalmem } from 'os';
import { readdir, readFile } from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';

function cpuSample() {
  let total = 0,
    idle = 0;
  for (const { times } of cpus()) {
    total += Object.values(times).reduce((a, b) => a + b, 0);
    idle += times.idle;
  }
  return { total, idle };
}

let last = cpuSample();
async function gpuUsage() {
  const values: number[] = [];
  for (const card of await readdir('/sys/class/drm').catch(() => [])) {
    if (!/^card\d+$/.test(card)) continue;
    const value = Number(await readFile(`/sys/class/drm/${card}/device/gpu_busy_percent`, 'utf8').catch(() => NaN));
    if (Number.isFinite(value)) values.push(value);
  }
  try {
    const { stdout } = await promisify(execFile)(
      'nvidia-smi',
      ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'],
      { timeout: 1500 },
    );
    values.push(...stdout.trim().split(/\s+/).filter(Boolean).map(Number).filter(Number.isFinite));
  } catch {
    /* No NVIDIA telemetry on this host. */
  }
  return values;
}

let cached: Promise<{ cpu: number | null; ram: number; gpu: number[] }> | undefined;
let sampled = 0;
export function resourceUsage() {
  if (!cached || Date.now() - sampled >= 2000) {
    sampled = Date.now();
    const now = cpuSample();
    const delta = now.total - last.total;
    const cpu = delta > 0 ? Math.round(100 * (1 - (now.idle - last.idle) / delta)) : null;
    last = now;
    const ram = Math.round(100 * (1 - freemem() / totalmem()));
    cached = gpuUsage().then((gpu) => ({ cpu, ram, gpu }));
  }
  return cached;
}
