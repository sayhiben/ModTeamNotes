export function formFields(data: unknown): Record<string, unknown> {
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
}

export function selection(field: unknown): string {
  return Array.isArray(field) && field.length === 1 && typeof field[0] === 'string' ? field[0] : '';
}

export function isId(value: string | undefined): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}
