export function add(a, b) { return a + b; }
export function mul(a, b) { return a * b; }
export function clamp(value, low, high) {
  if (low > high) throw new RangeError("low must not exceed high");
  return Math.min(high, Math.max(low, value));
}
export function mean(values) {
  if (values.length === 0) throw new RangeError("mean of an empty list is undefined");
  return values.reduce((s, v) => s + v, 0) / values.length;
}
export function median(values) {
  if (values.length === 0) throw new RangeError("median of an empty list is undefined");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
