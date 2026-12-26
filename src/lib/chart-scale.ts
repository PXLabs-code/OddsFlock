// Compute grid lines in whole percentage points or integer cents. In particular,
// rounding each interpolated tick independently can duplicate labels on flat markets.
export function chartScale(minimum: number, maximum: number, probability: boolean) {
  const units = probability ? 1 : 100
  const min = Math.floor(minimum * units)
  const max = Math.ceil(maximum * units)
  const range = max - min
  const target = Math.max(1, range / 3.5)
  const magnitude = 10 ** Math.floor(Math.log10(target))
  const steps = probability
    ? [1, 2, 3, 4, 5, 10, 15, 20, 25]
    : [1, 2, 2.5, 5, 10].map((factor) => Math.ceil(factor * magnitude))
  const step = !probability && range === 0 ? 100 : (steps.find((n) => n >= target) ?? 25)
  const width = 4 * step
  const aligned = Math.round((min + max - width) / (2 * step)) * step
  const start = Math.max(
    0,
    Math.min(probability ? 100 - width : Infinity, min, Math.max(max - width, aligned)),
  )
  const ticks = Array.from({ length: 5 }, (_, i) => (start + i * step) / units)
  const precision = ticks.some((n) => !Number.isInteger(n)) ? 2 : 0
  return { low: ticks[0], high: ticks[4], ticks, precision }
}
