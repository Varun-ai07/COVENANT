/** A small arithmetic library, none of which the tests touch. */

export function add(a, b) {
  return a + b;
}

export function sub(a, b) {
  return a - b;
}

export function mul(a, b) {
  return a * b;
}

export function divide(a, b) {
  if (b === 0) throw new Error('divide by zero');
  return a / b;
}

export function mean(values) {
  if (values.length === 0) throw new Error('empty');
  return values.reduce((s, v) => s + v, 0) / values.length;
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function sum(values) {
  return values.reduce((s, v) => s + v, 0);
}

export function clamp(value, low, high) {
  return Math.min(Math.max(value, low), high);
}
