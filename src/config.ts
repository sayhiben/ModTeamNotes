import { context, reddit } from '@devvit/web/server';
import type { UiResponse } from '@devvit/web/shared';
import { formFields, isId, selection } from './forms';
import { deletePair, getPair, listPairs, openDraft, savePair, type Pair } from './pairs';

const stale = { showToast: 'The saved pairs changed. Reopen the menu to use the latest version.' };

export async function pairEditor(pair?: Pair, nameError?: string): Promise<UiResponse> {
  const templates = await reddit.getPostFlairTemplates(context.subredditName);
  if (!templates.length) {
    return { showToast: 'Create a post flair in Mod Tools, then open this action again.' };
  }

  // Native forms return declared field values. Carry the edit revision in the selected option.
  const revision = pair?.revision ?? 'draft';
  const id = revision === 'draft' ? await openDraft(pair?.id) : pair?.id;
  if (!id) return stale;
  const row = `${id}:${revision}`;
  const options = templates.map(({ id, text }) => ({ value: `${row}:${id}`, label: text || id }));
  const savedFlair = pair && templates.some(({ id }) => id === pair.flairTemplateId);
  return {
    showForm: {
      name: 'savePair',
      form: {
          title: pair && revision !== 'draft' ? `Edit “${pair.label}”` : 'Add flair and comment pair',
          acceptLabel: revision === 'draft' ? 'Save pair' : 'Save changes',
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
      name: deleting ? 'deletePair' : 'editPair',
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

function selectedPair(field: unknown) {
  const [id, revision, extra] = selection(field).split(':');
  if (isId(id) && isId(revision) && extra === undefined) return { id, revision };
}

export async function editSelectedPair(data: unknown): Promise<UiResponse> {
  const chosen = selectedPair(formFields(data).pair);
  if (!chosen) return { showToast: 'Select a saved pair to edit.' };
  const pair = await getPair(chosen.id);
  return pair?.revision === chosen.revision ? pairEditor(pair) : stale;
}

export async function deleteSelectedPair(data: unknown): Promise<UiResponse> {
  const chosen = selectedPair(formFields(data).pairToDelete);
  if (!chosen) return { showToast: 'Select a saved pair to delete.' };
  const label = await deletePair(chosen.id, chosen.revision);
  return label === undefined ? stale : { showToast: `Deleted “${label}”.` };
}

export async function configureSave(data: unknown): Promise<UiResponse> {
  const fields = formFields(data);
  const [id, revision, flairTemplateId, extra] = selection(fields.flair).split(':');
  if (!isId(id) || (revision !== 'draft' && !isId(revision)) || !flairTemplateId || extra !== undefined) {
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
  const pair = { id, label: fields.label.trim(), flairTemplateId, markdown, revision };
  const result = await savePair(pair);
  if (result === 'duplicate-name') {
    return pairEditor(pair, 'A pair with this name already exists. Choose a different name.');
  }
  return result === 'saved' ? { showToast: `Saved “${pair.label}”.` } : stale;
}
