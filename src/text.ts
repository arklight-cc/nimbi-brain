/**
 * Filling templates from the persona: "{name}" is replaced by vars.name. Unknown names stay as they are,
 * so a typo in a persona shows up in the text instead of vanishing.
 */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (all, k: string) => (k in vars ? String(vars[k]) : all));
}

/** Escapes text for use inside a RegExp character class. */
export function classOf(chars: string): string {
  return `[${[...chars].map((c) => c.replace(/[\\\]^-]/g, '\\$&')).join('')}]`;
}
