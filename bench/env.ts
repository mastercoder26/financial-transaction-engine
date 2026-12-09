import { readFileSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { arch, cpus, loadavg, platform, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { median, percentile } from '../src/sim/stats.ts';

const PACKAGES = ['@electric-sql/pglite', 'typescript', 'tsx', 'vitest', 'pg', 'ioredis'];

function pkgVersion(name: string): string {
  try {
    const json = JSON.parse(readFileSync(new URL(`../node_modules/${name}/package.json`, import.meta.url), 'utf8')) as { version: string };
    return json.version;
  } catch {
    return 'not installed';
  }
}

/** Hardware, OS and package versions recorded with every benchmark run. */
export function environment(): Record<string, unknown> {
  const cpu = cpus();
  return {
    cpuModel: cpu[0]?.model ?? 'unknown',
    logicalCores: cpu.length,
    totalMemGiB: Number((totalmem() / 2 ** 30).toFixed(1)),
    platform: `${platform()} ${release()} ${arch()}`,
    node: process.version,
    loadAvgAtStart: loadavg(),
    packages: Object.fromEntries(PACKAGES.map((p) => [p, pkgVersion(p)])),
  };
}

/** Measure write(512B)+fdatasync latency on the benchmark filesystem (the WAL's durability floor). */
export async function fsyncProbe(samples: number): Promise<{ medianMs: number; p99Ms: number; samples: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'fte-fsync-'));
  const fh = await open(join(dir, 'probe.bin'), 'w');
  const buf = Buffer.alloc(512, 7);
  const lat: number[] = [];
  try {
    for (let i = 0; i < samples; i += 1) {
      const t0 = performance.now();
      await fh.write(buf);
      await fh.datasync();
      lat.push(performance.now() - t0);
    }
  } finally {
    await fh.close();
    await rm(dir, { recursive: true, force: true });
  }
  const sorted = [...lat].sort((a, b) => a - b);
  return { medianMs: median(lat), p99Ms: percentile(sorted, 99), samples };
}
