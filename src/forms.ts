import type { FormField } from '@devvit/web/shared';
import type { Pair } from './pairs';

export function flairAndCommentFields(
  templates: ReadonlyArray<{ id: string; text: string }>,
  token: string,
  defaults?: Pick<Pair, 'flairTemplateId' | 'markdown'>,
): FormField[] {
  // Devvit returns declared field values, so carry the form context in the flair choice.
  const options = templates.map(({ id, text }) => ({ value: `${token}:${id}`, label: text || id }));
  const available = defaults && templates.some(({ id }) => id === defaults.flairTemplateId);
  return [
    {
      type: 'select', name: 'flair', label: 'Post flair', required: true, options,
      defaultValue: available ? [`${token}:${defaults.flairTemplateId}`] : [],
      helpText: defaults && !available ? 'The saved flair was deleted. Choose a replacement.' : undefined,
    },
    {
      type: 'paragraph', name: 'markdown', label: 'Comment (Markdown)', required: true,
      defaultValue: defaults?.markdown ?? '', lineHeight: 6,
    },
  ];
}

export function parseMarkdown(markdown: unknown): { markdown: string } | { showToast: string } {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { showToast: 'Enter the Markdown comment to post.' };
  }
  if (Array.from(markdown).length > 10_000) {
    return { showToast: 'Reddit comments can be up to 10,000 characters long.' };
  }
  return { markdown };
}

export function formFields(data: unknown): Record<string, unknown> {
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
}

export function selection(field: unknown): string {
  return Array.isArray(field) && field.length === 1 && typeof field[0] === 'string' ? field[0] : '';
}

export function isId(value: string | undefined): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}
