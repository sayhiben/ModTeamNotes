import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chooseSavedPair, configureSave, deleteSelectedPair, editSelectedPair, pairEditor } from '../src/config';
import { getPair, listPairs } from '../src/pairs';
import { option } from './form';
import { redis, resetRedis } from './redis';

const { context, templates } = vi.hoisted(() => ({
  context: { subredditId: 't5_a', subredditName: 'first' },
  templates: vi.fn(),
}));

vi.mock('@devvit/web/server', async () => ({
  context, reddit: { getPostFlairTemplates: templates }, redis: (await import('./redis')).redis,
}));

const markdown = '    code block\n\n**Important**  \nNext line.\n';

beforeEach(() => {
  vi.resetAllMocks();
  resetRedis();
  context.subredditId = 't5_a';
  templates.mockResolvedValue([{ id: 'flair', text: 'Announcement' }]);
});

afterEach(() => { vi.useRealTimers(); });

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
  expect(menu.showForm?.name).toBe('editPair');
  expect(option(menu, 'pair', 'Notice')).toBeTruthy();
  context.subredditId = 't5_b';
  expect(await listPairs()).toEqual([]);
  expect(await getPair(pairs[0]!.id)).toBeUndefined();
  await configureSave(await newForm());
  expect((await listPairs()).map((p) => p.label)).toEqual(['Notice']);
});

it('reopens a conflicting add or rename with the draft intact', async () => {
  vi.useFakeTimers();
  await configureSave(await newForm());
  const draft = { ...await newForm(), label: '  nOTicE  ', markdown: '**Other**' };
  vi.advanceTimersByTime(14 * 60_000);
  const conflict = await configureSave(draft);
  expect(conflict.showForm?.form.fields).toMatchObject([
    { defaultValue: 'nOTicE', helpText: expect.stringMatching(/different name/) },
    { defaultValue: draft.flair },
    { defaultValue: draft.markdown },
  ]);
  vi.advanceTimersByTime(2 * 60_000);
  expect((await configureSave({ ...draft, label: 'Other' })).showToast).toBe('Saved “Other”.');
  const choice = option(await chooseSavedPair('edit'), 'pair', 'Other');
  const edit = await editSelectedPair({ pair: [choice] });
  const flair = [option(edit, 'flair', 'Announcement')];
  expect((await configureSave({ ...draft, flair })).showForm?.name).toBe('savePair');
  await configureSave({ ...draft, flair, label: ' OTHER ' });
  expect((await listPairs()).map((p) => p.label)).toEqual(['Notice', 'OTHER']);
});

it('prevents concurrent adds from claiming one pair name', async () => {
  const forms = await Promise.all([newForm(), newForm()]);
  await Promise.all(forms.map(configureSave));
  expect((await listPairs()).map((p) => p.label)).toEqual(['Notice']);
});

it('rejects an expired Add draft', async () => {
  vi.useFakeTimers();
  const form = await newForm();
  vi.advanceTimersByTime(15 * 60_000);
  expect((await configureSave(form)).showToast).toMatch(/changed/);
  expect(await listPairs()).toEqual([]);
});

it('consumes a create form atomically and keeps its deleted pair from returning', async () => {
  const create = await newForm();
  await configureSave(create);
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
  for (const data of [null, {}, { pair: choice.pairToDelete }, { pairToDelete: ['invalid'] },
    { pairToDelete: [...choice.pairToDelete, ...choice.pairToDelete] }]) {
    expect((await deleteSelectedPair(data)).showToast).toMatch(/Select a saved pair/);
  }
  expect((await listPairs()).map(p => p.label)).toEqual(['Notice']);
  redis.hGetAll.mockClear();
  expect((await deleteSelectedPair(choice)).showToast).toBe('Deleted “Notice”.');
  expect(redis.hGetAll).not.toHaveBeenCalled();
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

it('keeps a concurrent rename when Delete loses its watched transaction', async () => {
  await configureSave(await newForm());
  const choice = await deleteChoice('Notice');
  const editor = await chooseSavedPair('edit');
  const flair = [option(editor, 'flair', 'Announcement')];
  const read = redis.hGet.getMockImplementation()!;
  redis.hGet.mockImplementationOnce(async (key, id) => {
    const row = await read(key, id);
    await configureSave({ flair, label: 'Renamed', markdown });
    return row;
  });

  expect((await deleteSelectedPair(choice)).showToast).toMatch(/changed/);
  expect((await listPairs()).map(pair => pair.label)).toEqual(['Renamed']);
});
