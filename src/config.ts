import { randomUUID } from 'node:crypto';
import { context, reddit, redis } from '@devvit/web/server';
import type { UiResponse } from '@devvit/web/shared';

export type Pair = {
  id: string;
  label: string;
  flairTemplateId: string;
  markdown: string;
  revision: string;
};

const stale = { showToast: 'The saved pairs changed. Reopen the menu to use the latest version.' };

function isId(value: string | undefined): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

function pairsKey(): string {
  return `pairs:${context.subredditId}`;
}

export async function listPairs(): Promise<Pair[]> {
  const rows = await redis.hGetAll(pairsKey());
  return Object.values(rows)
    .map((row): Pair => JSON.parse(row))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export async function getPair(id: string): Promise<Pair | undefined> {
  const row = await redis.hGet(pairsKey(), id);
  return row ? JSON.parse(row) : undefined;
}

function formFields(data: unknown): Record<string, unknown> {
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
}

function selection(field: unknown): string {
  return Array.isArray(field) && field.length === 1 && typeof field[0] === 'string' ? field[0] : '';
}

async function editor(pair?: Pair, nameError?: string): Promise<UiResponse> {
  const templates = await reddit.getPostFlairTemplates(context.subredditName);
  if (!templates.length) {
    return { showToast: 'Create a post flair in Mod Tools, then open this action again.' };
  }

  // Native forms return declared field values. Carry the edit revision in the selected option.
  const row = `${pair?.id ?? randomUUID()}:${pair?.revision ?? 'new'}`;
  const options = templates.map(({ id, text }) => ({ value: `${row}:${id}`, label: text || id }));
  const savedFlair = pair && templates.some(({ id }) => id === pair.flairTemplateId);
  return {
    showForm: {
      name: 'editPair',
      form: {
        title: pair && pair.revision !== 'new' ? 'Edit flair and comment' : 'Add flair and comment',
        acceptLabel: 'Save pair',
        fields: [
          {
            type: 'string', name: 'label', label: 'Pair name', required: true,
            helpText: nameError ?? 'Choose a unique name that moderators will see when picking a pair.',
            defaultValue: pair?.label ?? '',
          },
          {
            type: 'select', name: 'flair', label: 'Post flair', required: true, options,
            defaultValue: savedFlair ? [`${row}:${pair.flairTemplateId}`] : [],
            helpText: pair && !savedFlair ? 'The saved flair was deleted. Choose a replacement.' : undefined,
          },
          {
            type: 'paragraph', name: 'markdown', label: 'Comment (Markdown)', required: true,
            helpText: 'The app account will post this comment when a moderator applies the pair.',
            defaultValue: pair?.markdown ?? '', lineHeight: 6,
          },
        ],
      },
    },
  };
}

export async function configure(): Promise<UiResponse> {
  const pairs = await listPairs();
  if (!pairs.length) return editor();
  return {
    showForm: {
      name: 'managePairs',
      form: {
        title: 'Manage flair and comment pairs',
        acceptLabel: 'Continue',
        fields: [
          {
            type: 'select', name: 'pair', label: 'Add or edit a pair', required: true,
            options: [
              { label: 'Add a new pair', value: 'new' },
              ...pairs.map(({ id, revision, label }) => ({ label, value: `${id}:${revision}` })),
            ],
          },
          {
            type: 'boolean', name: 'remove', label: 'Delete the selected pair', defaultValue: false,
          },
        ],
      },
    },
  };
}

// Watch the whole hash so two forms cannot claim the same name on different rows.
async function changePair(id: string, revision: string | undefined, replacement?: Pair): Promise<UiResponse> {
  const key = pairsKey();
  const txn = await redis.watch(key);
  const pairs = await listPairs();
  const current = pairs.find((pair) => pair.id === id);
  if (current?.revision !== revision) {
    await txn.unwatch();
    return stale;
  }
  if (replacement) {
    const name = replacement.label.toLowerCase();
    if (pairs.some((pair) => pair.id !== id && pair.label.trim().toLowerCase() === name)) {
      await txn.unwatch();
      return editor(
        { ...replacement, revision: revision ?? 'new' },
        'A pair with this name already exists. Choose a different name.',
      );
    }
  }
  await txn.multi();
  if (replacement) {
    await txn.hSet(key, { [id]: JSON.stringify(replacement) });
  } else {
    await txn.hDel(key, [id]);
  }
  const [result] = await txn.exec();
  if (typeof result !== 'number') return stale;
  return { showToast: replacement ? 'Saved the flair and comment pair.' : 'Deleted the pair.' };
}

export async function configureManage(data: unknown): Promise<UiResponse> {
  const fields = formFields(data);
  const chosen = selection(fields.pair);
  if (chosen === 'new') {
    return fields.remove === true ? { showToast: 'Select a saved pair to delete.' } : editor();
  }
  const [id, revision, extra] = chosen.split(':');
  if (!isId(id) || !isId(revision) || extra !== undefined) {
    return { showToast: 'Select a saved pair or add a new one.' };
  }
  if (fields.remove === true) return changePair(id, revision);
  const pair = await getPair(id);
  return pair ? editor(pair) : stale;
}

export async function configureSave(data: unknown): Promise<UiResponse> {
  const fields = formFields(data);
  const [id, revision, flairTemplateId, extra] = selection(fields.flair).split(':');
  if (!isId(id) || (revision !== 'new' && !isId(revision)) || !flairTemplateId || extra !== undefined) {
    return { showToast: 'Select one post flair.' };
  }
  if (typeof fields.label !== 'string' || !fields.label.trim()) {
    return { showToast: 'Enter a name for this pair.' };
  }
  const markdown = fields.markdown;
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { showToast: 'Enter the Markdown comment to post.' };
  }
  if (Array.from(markdown).length > 10_000) {
    return { showToast: 'Reddit comments can be up to 10,000 characters long.' };
  }
  const templates = await reddit.getPostFlairTemplates(context.subredditName);
  if (!templates.some(({ id }) => id === flairTemplateId)) {
    return { showToast: 'That post flair is no longer available. Reopen the form and choose another.' };
  }
  const pair: Pair = { id, label: fields.label.trim(), flairTemplateId, markdown, revision: randomUUID() };
  return changePair(id, revision === 'new' ? undefined : revision, pair);
}
