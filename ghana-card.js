const GHANA_CARD_PATTERN = /^GHA-\d{9}-\d$/i;

export function getGhanaCardLastFour(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  if (!GHANA_CARD_PATTERN.test(normalized)) return null;
  return normalized.replace(/\D/g, "").slice(-4);
}
