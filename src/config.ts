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

function draftKey(id: string): string {
  return `pair-draft:${context.subredditId}:${id}`;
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

type EditorPair = Omit<Pair, 'id'> & { id?: string };

export async function pairEditor(pair?: EditorPair, nameError?: string): Promise<UiResponse> {
  const templates = await reddit.getPostFlairTemplates(context.subredditName);
  if (!templates.length) {
    return { showToast: 'Create a post flair in Mod Tools, then open this action again.' };
  }

  // Native forms return declared field values. Carry the edit revision in the selected option.
  const id = pair?.id ?? randomUUID();
  const revision = pair?.revision ?? 'new';
  if (revision === 'new') {
    // A reopened name conflict can extend its own draft, but cannot revive a consumed one.
    const issued = await redis.set(draftKey(id), '1', {
      expiration: new Date(Date.now() + 15 * 60_000), ...(pair?.id ? { xx: true } : { nx: true }),
    });
    if (issued !== 'OK') return stale;
  }
  const row = `${id}:${revision === 'new' ? 'draft' : revision}`;
  const options = templates.map(({ id, text }) => ({ value: `${row}:${id}`, label: text || id }));
  const savedFlair = pair && templates.some(({ id }) => id === pair.flairTemplateId);
  return {
    showForm: {
      name: 'editPair',
      form: {
        title: pair && revision !== 'new' ? `Edit “${pair.label}”` : 'Add flair and comment pair',
        acceptLabel: revision === 'new' ? 'Save pair' : 'Save changes',
        cancelLabel: 'Cancel',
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
            helpText: 'Applying this pair updates the pinned app comment on the selected post.',
            defaultValue: pair?.markdown ?? '', lineHeight: 6,
          },
        ],
      },
    },
  };
}

export async function chooseSavedPair(action: 'edit' | 'delete'): Promise<UiResponse> {
  const pairs = await listPairs();
  if (!pairs.length) {
    return { showToast: `There are no saved pairs to ${action}. Choose “Add flair and comment pair” in the subreddit menu.` };
  }
  if (action === 'edit' && pairs.length === 1) return pairEditor(pairs[0]);
  const deleting = action === 'delete';
  return {
    showForm: {
      name: deleting ? 'deletePair' : 'managePairs',
      form: {
        title: deleting ? 'Delete flair and comment pair' : 'Edit flair and comment pair',
        ...(deleting && { description: 'Deleting the selected pair removes it from this community’s Apply menu.' }),
        acceptLabel: deleting ? 'Delete pair' : 'Open editor',
        cancelLabel: 'Cancel',
        fields: [{
          type: 'select', name: deleting ? 'pairToDelete' : 'pair',
          label: deleting ? 'Pair to delete' : 'Pair to edit', required: true, defaultValue: [],
          options: pairs.map(({ id, revision, label }) => ({ label, value: `${id}:${revision}` })),
        }],
      },
    },
  };
}

// Watch the whole hash so two forms cannot claim the same name on different rows.
async function changePair(id: string, revision: string | undefined, replacement?: Pair): Promise<UiResponse> {
  const key = pairsKey();
  const draft = revision === undefined ? draftKey(id) : undefined;
  const txn = draft ? await redis.watch(key, draft) : await redis.watch(key);
  const pairs = await listPairs();
  const current = pairs.find((pair) => pair.id === id);
  const label = replacement?.label ?? current?.label;
  if (!label || current?.revision !== revision || (draft && await redis.get(draft) !== '1')) {
    await txn.unwatch();
    return stale;
  }
  if (replacement) {
    const name = replacement.label.toLowerCase();
    if (pairs.some((pair) => pair.id !== id && pair.label.trim().toLowerCase() === name)) {
      await txn.unwatch();
      return pairEditor(
        { ...replacement, revision: revision ?? 'new' },
        'A pair with this name already exists. Choose a different name.',
      );
    }
  }
  await txn.multi();
  if (replacement) {
    await txn.hSet(key, { [id]: JSON.stringify(replacement) });
    if (draft) await txn.del(draft);
  } else {
    await txn.hDel(key, [id]);
  }
  const [result] = await txn.exec();
  if (typeof result !== 'number') return stale;
  return { showToast: replacement ? `Saved “${label}”.` : `Deleted “${label}”.` };
}

function selectedPair(field: unknown) {
  const [id, revision, extra] = selection(field).split(':');
  if (isId(id) && isId(revision) && extra === undefined) return { id, revision };
}

export async function editSelectedPair(data: unknown): Promise<UiResponse> {
  const fields = formFields(data);
  // A management form opened before the menu update can still be submitted.
  if (fields.remove === true) {
    return { showToast: 'Choose “Delete flair and comment pair” in the subreddit menu to confirm deletion.' };
  }
  if (selection(fields.pair) === 'new') return pairEditor();
  const chosen = selectedPair(fields.pair);
  if (!chosen) return { showToast: 'Select a saved pair to edit.' };
  const pair = await getPair(chosen.id);
  return pair?.revision === chosen.revision ? pairEditor(pair) : stale;
}

export async function deleteSelectedPair(data: unknown): Promise<UiResponse> {
  const chosen = selectedPair(formFields(data).pairToDelete);
  if (!chosen) return { showToast: 'Select a saved pair to delete.' };
  return changePair(chosen.id, chosen.revision);
}

export async function configureSave(data: unknown): Promise<UiResponse> {
  const fields = formFields(data);
  const [id, revision, flairTemplateId, extra] = selection(fields.flair).split(':');
  const creating = revision === 'draft' || revision === 'new';
  if (!isId(id) || (!creating && !isId(revision)) || !flairTemplateId || extra !== undefined) {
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
  // Early Add forms carried 'new' before Redis draft keys were introduced.
  // Issue a fresh ID and require confirmation so replaying one cannot restore a deleted row.
  if (revision === 'new' && !await redis.get(draftKey(id)) && !await getPair(id)) {
    return pairEditor({ label: fields.label, flairTemplateId, markdown, revision: 'new' },
      'Review your recovered draft and select Save pair to confirm.');
  }
  const templates = await reddit.getPostFlairTemplates(context.subredditName);
  if (!templates.some(({ id }) => id === flairTemplateId)) {
    return { showToast: 'That post flair is no longer available. Reopen the form and choose another.' };
  }
  const pair: Pair = { id, label: fields.label.trim(), flairTemplateId, markdown, revision: randomUUID() };
  return changePair(id, creating ? undefined : revision, pair);
}
