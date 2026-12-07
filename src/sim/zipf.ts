/**
 * Zipf(s) sampler over ranks 0..n-1 with P(k) ∝ 1/(k+1)^s, via inverse-CDF binary search.
 * s = 0 is uniform; larger s concentrates traffic on a few hot accounts.
 */
export class ZipfSampler {
  private readonly cdf: Float64Array;

  constructor(
    readonly n: number,
    readonly s: number,
  ) {
    const w = Array.from({ length: n }, (_, k) => 1 / (k + 1) ** s);
    const total = w.reduce((a, b) => a + b, 0);
    let acc = 0;
    this.cdf = Float64Array.from(w, (x) => (acc += x / total));
  }

  /** Draw a rank using a uniform variate `u` in [0, 1). */
  sample(u: number): number {
    let lo = 0;
    let hi = this.n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.cdf[mid] ?? 1) < u) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Probability mass of the hottest rank. */
  topShare(): number {
    return this.cdf[0] ?? 0;
  }
}
