export function slugify(text) {
  return text.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
export function truncate(text, max) {
  if (max < 1) throw new RangeError("max must be positive");
  return text.length <= max ? text : `${text.slice(0, max - 1)}\u2026`;
}
export function wordCount(text) {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}
