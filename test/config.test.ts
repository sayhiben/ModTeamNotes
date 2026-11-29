import type { UiResponse } from '@devvit/web/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { chooseSavedPair, configureSave, deleteSelectedPair, editSelectedPair, getPair, listPairs, pairEditor } from '../src/config.js';

const { context, templates, redis } = vi.hoisted(() => ({
  context: { subredditId: 't5_a', subredditName: 'first' },
  templates: vi.fn(),
  redis: { hGetAll: vi.fn(), hGet: vi.fn(), watch: vi.fn(), get: vi.fn(), set: vi.fn() },
}));

vi.mock('@devvit/web/server', () => ({ context, reddit: { getPostFlairTemplates: templates }, redis }));

const markdown = '    code block\n\n**Important**  \nNext line.\n';
const storage = new Map<string, Record<string, string>>();
const drafts = new Map<string, string>();

function rows(key: string): Record<string, string> {
  const value = storage.get(key) ?? {};
  storage.set(key, value);
  return value;
}

beforeEach(() => {
  vi.resetAllMocks();
  storage.clear();
  drafts.clear();
  context.subredditId = 't5_a';
  templates.mockResolvedValue([{ id: 'flair', text: 'Announcement' }]);
  redis.hGetAll.mockImplementation(rows);
  redis.hGet.mockImplementation((key: string, id: string) => rows(key)[id]);
  redis.get.mockImplementation((key: string) => drafts.get(key));
  redis.set.mockImplementation((key: string, value: string, opts: { nx?: boolean; xx?: boolean }) => {
    if ((opts.nx && drafts.has(key)) || (opts.xx && !drafts.has(key))) return '';
    drafts.set(key, value);
    return 'OK';
  });
  redis.watch.mockImplementation((...keys: string[]) => {
    const snapshot = () => JSON.stringify(keys.map(key => [storage.get(key) ?? {}, drafts.get(key)]));
    const before = snapshot();
    const writes: (() => void)[] = [];
    return {
      unwatch: vi.fn(), multi: vi.fn(),
      hSet: (key: string, data: Record<string, string>) => {
        writes.push(() => Object.assign(rows(key), data));
      },
      hDel: (key: string, [id]: [string]) => {
        writes.push(() => { delete rows(key)[id]; });
      },
      del: (key: string) => writes.push(() => drafts.delete(key)),
      exec: () => {
        if (snapshot() !== before) return [];
        return writes.map(write => { write(); return 1; });
      },
    };
  });
});

function option(response: UiResponse, fieldName: string, label: string): string {
  const field = response.showForm?.form.fields.find((f) => 'name' in f && f.name === fieldName);
  if (field?.type !== 'select') throw new Error(`Missing select field ${fieldName}`);
  const value = field.options.find((o) => o.label === label)?.value;
  if (!value) throw new Error(`Missing option ${label} in ${fieldName}`);
  return value;
}

async function newForm() {
  const form = await pairEditor();
  return { flair: [option(form, 'flair', 'Announcement')], label: 'Notice', markdown };
}

async function deleteChoice(label: string) {
  return { pairToDelete: [option(await chooseSavedPair('delete'), 'pairToDelete', label)] };
}

it.each(['edit', 'delete'] as const)('points an empty %s menu to Add without creating a draft', async action => {
  expect((await chooseSavedPair(action)).showToast).toContain('Add flair and comment pair');
  expect(redis.set).not.toHaveBeenCalled();
});

it('creates distinct named pairs sharing a template and lists them per subreddit', async () => {
  const first = await newForm();
  await configureSave(first);
  await configureSave(first); // Double submission uses the original row ID.
  await configureSave({ ...await newForm(), label: 'Clarification', markdown: 'Different comment.' });

  const pairs = await listPairs();
  expect(pairs.map((p) => p.label)).toEqual(['Clarification', 'Notice']);
  expect(pairs.map((p) => p.flairTemplateId)).toEqual(['flair', 'flair']);
  expect(pairs.map((p) => p.markdown)).toEqual(['Different comment.', markdown]);
  const menu = await chooseSavedPair('edit');
  expect(menu.showForm?.name).toBe('managePairs');
  expect(option(menu, 'pair', 'Notice')).toBeTruthy();
  context.subredditId = 't5_b';
  expect(await listPairs()).toEqual([]);
  expect(await getPair(pairs[0]!.id)).toBeUndefined();
  await configureSave(await newForm());
  expect((await listPairs()).map((p) => p.label)).toEqual(['Notice']);
});

it('reopens a conflicting add or rename with the draft intact', async () => {
  await configureSave(await newForm());
  const draft = { ...await newForm(), label: '  nOTicE  ', markdown: '**Other**' };
  const conflict = await configureSave(draft);
  expect(conflict.showForm?.form.fields).toMatchObject([
    { defaultValue: 'nOTicE', helpText: expect.stringMatching(/different name/) },
    { defaultValue: draft.flair },
    { defaultValue: draft.markdown },
  ]);
  await configureSave({ ...draft, label: 'Other' });
  const choice = option(await chooseSavedPair('edit'), 'pair', 'Other');
  const edit = await editSelectedPair({ pair: [choice] });
  const flair = [option(edit, 'flair', 'Announcement')];
  expect((await configureSave({ ...draft, flair })).showForm?.name).toBe('editPair');
  await configureSave({ ...draft, flair, label: ' OTHER ' });
  expect((await listPairs()).map((p) => p.label)).toEqual(['Notice', 'OTHER']);
});

it('prevents concurrent adds from claiming one pair name', async () => {
  const forms = await Promise.all([newForm(), newForm()]);
  await Promise.all(forms.map(configureSave));
  expect((await listPairs()).map((p) => p.label)).toEqual(['Notice']);
});

it('recovers an unkeyed legacy Add without saving until the moderator confirms', async () => {
  const original = (await newForm()).flair[0]!;
  const legacy = { label: 'Older draft', markdown, flair: [original.replace(':draft:', ':new:')] };
  drafts.clear();
  const recovered = await configureSave(legacy);
  const issued = option(recovered, 'flair', 'Announcement');
  expect(issued.split(':')[0]).not.toBe(original.split(':')[0]);
  expect(recovered.showForm?.form.fields).toMatchObject([
    { defaultValue: legacy.label }, { defaultValue: [issued] }, { defaultValue: markdown },
  ]);
  expect(await listPairs()).toEqual([]);
  await configureSave({ ...legacy, flair: [issued] });
  expect(await listPairs()).toMatchObject([{ label: legacy.label, markdown }]);
});

it('still accepts live keyed Add forms issued by the previous version', async () => {
  const form = await newForm();
  form.flair = form.flair.map(value => value.replace(':draft:', ':new:'));
  expect((await configureSave(form)).showToast).toMatch(/Saved/);
  expect((await configureSave(form)).showToast).toMatch(/changed/);
  expect(await listPairs()).toHaveLength(1);
});

it('consumes a create form atomically and keeps its deleted pair from returning', async () => {
  const create = await newForm();
  await configureSave(create);
  expect(drafts.size).toBe(0);
  await deleteSelectedPair(await deleteChoice('Notice'));

  expect((await configureSave(create)).showToast).toMatch(/changed/);
  expect(await listPairs()).toEqual([]);
  await configureSave(await newForm());
  expect((await listPairs()).map(p => p.label)).toEqual(['Notice']);
});

it('edits one row and rejects an edit or delete from an older revision', async () => {
  await configureSave(await newForm());
  await configureSave({ ...await newForm(), label: 'Second' });
  const choice = { pair: [option(await chooseSavedPair('edit'), 'pair', 'Notice')] };
  const deletion = await deleteChoice('Notice');
  const editor = await editSelectedPair(choice);
  const flair = option(editor, 'flair', 'Announcement');
  expect(editor.showForm?.form.fields).toMatchObject([
    { name: 'label', defaultValue: 'Notice' },
    { name: 'flair', defaultValue: [flair] },
    { name: 'markdown', defaultValue: markdown },
  ]);
  const form = { flair: [flair], label: 'Updated', markdown };
  await configureSave(form);
  await configureSave({ ...form, label: 'Stale' });
  expect((await editSelectedPair(choice)).showToast).toMatch(/changed/);
  expect((await deleteSelectedPair(deletion)).showToast).toMatch(/changed/);
  expect((await listPairs()).map((p) => p.label)).toEqual(['Second', 'Updated']);

  expect((await deleteSelectedPair(await deleteChoice('Updated'))).showToast).toBe('Deleted “Updated”.');
  expect((await listPairs()).map((p) => p.label)).toEqual(['Second']);
});

it('keeps Markdown when editing a deleted template, and rejects a stale flair submission', async () => {
  const first = await newForm();
  await configureSave(first);
  templates.mockResolvedValue([{ id: 'other', text: 'News' }]);
  expect((await chooseSavedPair('edit')).showForm?.form.fields).toMatchObject([
    { name: 'label' }, { defaultValue: [], helpText: expect.stringMatching(/deleted/) }, { defaultValue: markdown },
  ]);
  expect(await configureSave(first)).toEqual({ showToast: expect.stringMatching(/no longer available/) });
});

it('can delete a saved pair after the community removes all flair templates', async () => {
  await configureSave(await newForm());
  templates.mockResolvedValue([]);
  const choice = await deleteChoice('Notice');
  for (const data of [null, {}, { pair: choice.pairToDelete }, { pairToDelete: ['new'] },
    { pairToDelete: [...choice.pairToDelete, ...choice.pairToDelete] }]) {
    expect((await deleteSelectedPair(data)).showToast).toMatch(/Select a saved pair/);
  }
  expect((await listPairs()).map(p => p.label)).toEqual(['Notice']);
  expect((await deleteSelectedPair(choice)).showToast).toBe('Deleted “Notice”.');
  expect((await deleteSelectedPair(choice)).showToast).toMatch(/changed/);
  expect(await listPairs()).toEqual([]);
});

it('explains how to configure a community without post flairs', async () => {
  templates.mockResolvedValue([]);
  expect(await pairEditor()).toEqual({ showToast: expect.stringMatching(/Create a post flair/) });
});

it('rejects incomplete, ambiguous and oversized submissions', async () => {
  const valid = await newForm();
  for (const data of [null, {}, { ...valid, flair: [] }, { ...valid, flair: [...valid.flair, ...valid.flair] },
    { ...valid, label: '  ' }, { ...valid, markdown: '\n  ' }, { ...valid, markdown: 'x'.repeat(10_001) }]) {
    expect(await configureSave(data)).toHaveProperty('showToast');
  }
  expect(await listPairs()).toEqual([]);
});

it('reports a write interrupted by another moderator', async () => {
  await configureSave(await newForm());
  const choice = await deleteChoice('Notice');
  redis.watch.mockResolvedValue({ multi: vi.fn(), hDel: vi.fn(), exec: vi.fn().mockResolvedValue([]) });
  expect(await deleteSelectedPair(choice)).toEqual({
    showToast: expect.stringMatching(/changed/),
  });
  expect(await listPairs()).toHaveLength(1);
});
