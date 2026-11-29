import type { UiResponse } from '@devvit/web/shared';

export function option(response: UiResponse, name: string, label: string): string {
  const field = response.showForm?.form.fields.find((field) => field.type === 'select' && field.name === name);
  if (field?.type !== 'select') throw new Error(`Missing select field ${name}`);
  const selected = field.options.find((entry) => entry.label === label);
  if (!selected) throw new Error(`Missing option ${label} in ${name}`);
  return selected.value;
}
