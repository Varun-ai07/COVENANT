/**
 * Parse a duration string such as "1h30m", "90s" or "2.5m" into milliseconds,
 * and format milliseconds back into the shortest duration that parses to the
 * same value. The unit table is the only place the scale lives.
 */

const UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
const ORDER = ["d", "h", "m", "s", "ms"];
const PART = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/g;

export function parseDuration(text) {
  if (typeof text !== "string" || text.trim() === "") {
    throw new TypeError("duration must be a non-empty string");
  }
  const pattern = new RegExp(PART.source, "g");
  let total = 0;
  let parts = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    total += Number(match[1]) * UNITS[match[2]];
    parts += 1;
  }
  if (parts === 0) {
    throw new SyntaxError("not a duration: " + text);
  }
  return Math.round(total);
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError("duration must be a finite, non-negative number");
  }
  let rest = Math.round(ms);
  const out = [];
  for (const unit of ORDER) {
    const size = UNITS[unit];
    const count = Math.floor(rest / size);
    if (count > 0) {
      out.push(count + unit);
      rest -= count * size;
    }
  }
  return out.length > 0 ? out.join("") : "0ms";
}

export function addDurations(...durations) {
  return durations.reduce((sum, value) => sum + parseDuration(value), 0);
}
