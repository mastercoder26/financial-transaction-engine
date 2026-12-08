import { describe, expect, it } from 'vitest';
import { decodeJson, encodeJson } from '../src/state/codec.ts';
import { mulberry32 } from '../src/sim/rng.ts';
import { percentile, sig } from '../src/sim/stats.ts';
import { ZipfSampler } from '../src/sim/zipf.ts';

describe('simulation utilities', () => {
  it('Zipf sampler: uniform at s=0 and matching the analytic top-rank share at s=1', () => {
    const r = mulberry32(1);
    const uniform = new ZipfSampler(10, 0);
    const counts = new Array(10).fill(0);
    for (let i = 0; i < 50_000; i += 1) counts[uniform.sample(r())] += 1;
    counts.forEach((c) => expect(Math.abs(c / 50_000 - 0.1)).toBeLessThan(0.01));
    const skewed = new ZipfSampler(1000, 1);
    const harmonic = Array.from({ length: 1000 }, (_, k) => 1 / (k + 1)).reduce((a, b) => a + b, 0);
    expect(skewed.topShare()).toBeCloseTo(1 / harmonic, 6);
    let top = 0;
    for (let i = 0; i < 50_000; i += 1) if (skewed.sample(r()) === 0) top += 1;
    expect(Math.abs(top / 50_000 - 1 / harmonic)).toBeLessThan(0.01);
  });

  it('percentiles and significant-digit rounding', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 50)).toBe(50);
    expect(percentile(xs, 99)).toBe(99);
    expect(sig(123456.789)).toBe(123500);
    expect(sig(0.000123456)).toBe(0.0001235);
  });

  it('bigint JSON codec round-trips amounts beyond 2^53 exactly', () => {
    const v = { amount: 9_007_199_254_740_993n, nested: [{ x: -5n }], plain: 3 };
    expect(decodeJson(encodeJson(v))).toEqual(v);
  });
});
