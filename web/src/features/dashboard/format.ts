export function formatMetric(value: number | undefined | null): string {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString()
    : "—";
}

export function countLabel(
  value: number | undefined | null,
  singular: string,
  plural: string
): string {
  const formatted = formatMetric(value);
  const word = value === 1 ? singular : plural;
  return `${formatted} ${word}`;
}
