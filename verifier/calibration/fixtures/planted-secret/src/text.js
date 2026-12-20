export function slugify(input) {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function titleCase(input) {
  return input
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

export function truncate(input, limit) {
  if (limit <= 0) return "";
  if (input.length <= limit) return input;
  return `${input.slice(0, Math.max(0, limit - 1))}…`;
}

export function wordCount(input) {
  return input.split(/\s+/).filter(Boolean).length;
}

export function normalizeWhitespace(input) {
  return input.replace(/\s+/g, " ").trim();
}
