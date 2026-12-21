export function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

export function variance(values) {
  if (values.length < 2) throw new RangeError("variance needs at least two values");
  const avg = sum(values) / values.length;
  return sum(values.map((value) => (value - avg) ** 2)) / (values.length - 1);
}

export function stdev(values) {
  return Math.sqrt(variance(values));
}

export function quantile(values, q) {
  if (q < 0 || q > 1) throw new RangeError("quantile must be between 0 and 1");
  if (values.length === 0) throw new RangeError("quantile of an empty list is undefined");
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export function histogram(values, buckets) {
  if (buckets < 1) throw new RangeError("buckets must be positive");
  if (values.length === 0) throw new RangeError("histogram of an empty list is undefined");
  const low = Math.min(...values);
  const high = Math.max(...values);
  const width = high === low ? 1 : (high - low) / buckets;
  const counts = new Array(buckets).fill(0);
  for (const value of values) {
    const index = Math.min(buckets - 1, Math.floor((value - low) / width));
    counts[index] += 1;
  }
  return counts;
}
