export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SLUG_MAX_LENGTH = 32;
export const SLUG_ERROR_MESSAGE =
  "Slug must be 1-32 characters, start with a lowercase letter or digit, and contain only lowercase letters, digits, or '-'.";

export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/, "");
}

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug.trim());
}
