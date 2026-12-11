// Templates replace each `{path}` with a value, and hold no logic. `{url}` is the URL of the target.
const PLACEHOLDER = /\{([^{}\s]+)\}/g

/** The paths of a template, without `url`. */
export const templatePaths = (template: string): string[] =>
  [...new Set([...template.matchAll(PLACEHOLDER)].map((m) => m[1]!))].filter((p) => p !== 'url')

/** The text of a value in a template. A list gives its items, joined with a comma. A missing value gives nothing. */
export function asText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) return value.map(asText).join(', ')
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** The template with each path of `values` replaced. Any other placeholder stays as it is. */
export const fillTemplate = (template: string, values: Record<string, string>): string =>
  template.replace(PLACEHOLDER, (all, path: string) => (Object.hasOwn(values, path) ? values[path]! : all))

export const hasPlaceholder = (template: string): boolean => template.search(PLACEHOLDER) !== -1
