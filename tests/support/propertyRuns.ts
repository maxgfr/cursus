/** An invalid override must fail, not give a false green with zero generated cases. */
export function propertyRuns(defaultRuns = 100, raw = process.env.FC_RUNS): number {
  const runs = raw === undefined ? defaultRuns : Number(raw)
  if (!Number.isSafeInteger(runs) || runs <= 0) throw new Error('FC_RUNS must be a positive integer')
  return runs
}

/** Keep the regular CI timeout unchanged and budget proportionally for explicitly deeper simulations. */
export function simulationTimeout(base: number, runs: number): number {
  return base * Math.max(1, Math.ceil(runs / 1000))
}
