const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];

export function scaleOf(bytes) {
  let scale = 0;
  let value = bytes;
  while (value >= 1024 && scale < UNITS.length - 1) {
    value = value / 1024;
    scale += 1;
  }
  return scale;
}

export function toUnit(bytes, unit) {
  const target = UNITS.indexOf(unit);
  if (target < 0) throw new RangeError(`unknown unit: ${unit}`);
  return bytes / Math.pow(1024, target);
}

export function format(bytes) {
  const scale = scaleOf(bytes);
  const value = bytes / Math.pow(1024, scale);
  return `${Math.round(value * 10) / 10} ${UNITS[scale]}`;
}

export function parse(text) {
  const match = String(text).trim().match(/^(-?\d+(?:\.\d+)?)\s*([A-Za-z]+)$/);
  if (!match) throw new TypeError(`not a size: ${text}`);
  const unit = match[2];
  return Math.round(Number(match[1]) * Math.pow(1024, UNITS.indexOf(unit)));
}

export function isBytes(text) {
  return /^-?\d+(?:\.\d+)?\s*[A-Za-z]+$/.test(String(text).trim());
}
