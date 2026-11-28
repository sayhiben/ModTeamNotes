import type { UiResponse } from '@devvit/web/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { configure, configureManage, configureSave, getPair, listPairs } from '../src/config.js';

const { context, templates, redis } = vi.hoisted(() => ({
  context: { subredditId: 't5_a', subredditName: 'first' },
  templates: vi.fn(),
  redis: { hGetAll: vi.fn(), hGet: vi.fn(), watch: vi.fn() },
}));

vi.mock('@devvit/web/server', () => ({ context, reddit: { getPostFlairTemplates: templates }, redis }));

const markdown = '    code block\n\n**Important**  \nNext line.\n';
const storage = new Map<string, Record<string, string>>();

function rows(key: string): Record<string, string> {
  const value = storage.get(key) ?? {};
  storage.set(key, value);
  return value;
}

beforeEach(() => {
  vi.resetAllMocks();
  storage.clear();
  context.subredditId = 't5_a';
  templates.mockResolvedValue([{ id: 'flair', text: 'Announcement' }]);
  redis.hGetAll.mockImplementation(rows);
  redis.hGet.mockImplementation((key: string, id: string) => rows(key)[id]);
  redis.watch.mockImplementation((watchedKey: string) => {
    const snapshot = JSON.stringify(rows(watchedKey));
    let update: () => void;
    return {
      unwatch: vi.fn(), multi: vi.fn(),
      hSet: (key: string, data: Record<string, string>) => {
        update = () => Object.assign(rows(key), data);
      },
      hDel: (key: string, [id]: [string]) => {
        update = () => { delete rows(key)[id]; };
      },
      exec: () => {
        if (JSON.stringify(rows(watchedKey)) !== snapshot) return [];
        update();
        return [1];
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
  const menu = await configure();
  const form = menu.showForm?.name === 'editPair' ? menu : await configureManage({ pair: ['new'] });
  return { flair: [option(form, 'flair', 'Announcement')], label: 'Notice', markdown };
}

it('creates distinct named pairs sharing a template and lists them per subreddit', async () => {
  const first = await newForm();
  await configureSave(first);
  await configureSave(first); // Double submission uses the original row ID.
  await configureSave({ ...await newForm(), label: 'Clarification', markdown: 'Different comment.' });

  const pairs = await listPairs();
  expect(pairs.map((p) => p.label)).toEqual(['Clarification', 'Notice']);
  expect(pairs.map((p) => p.flairTemplateId)).toEqual(['flair', 'flair']);
  expect(pairs.map((p) => p.markdown)).toEqual(['Different comment.', markdown]);
  const menu = await configure();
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
  const choice = option(await configure(), 'pair', 'Other');
  const edit = await configureManage({ pair: [choice] });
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

it('edits one row and rejects an edit or delete from an older revision', async () => {
  await configureSave(await newForm());
  await configureSave({ ...await newForm(), label: 'Second' });
  const choice = { pair: [option(await configure(), 'pair', 'Notice')] };
  const editor = await configureManage(choice);
  const flair = option(editor, 'flair', 'Announcement');
  expect(editor.showForm?.form.fields).toMatchObject([
    { name: 'label', defaultValue: 'Notice' },
    { name: 'flair', defaultValue: [flair] },
    { name: 'markdown', defaultValue: markdown },
  ]);
  const form = { flair: [flair], label: 'Updated', markdown };
  await configureSave(form);
  await configureSave({ ...form, label: 'Stale' });
  await configureManage({ ...choice, remove: true });
  expect((await listPairs()).map((p) => p.label)).toEqual(['Second', 'Updated']);

  const latest = option(await configure(), 'pair', 'Updated');
  await configureManage({ pair: [latest], remove: true });
  expect((await listPairs()).map((p) => p.label)).toEqual(['Second']);
});

it('keeps Markdown when editing a deleted template, and rejects a stale flair submission', async () => {
  const first = await newForm();
  await configureSave(first);
  const choice = option(await configure(), 'pair', 'Notice');
  templates.mockResolvedValue([{ id: 'other', text: 'News' }]);
  expect((await configureManage({ pair: [choice] })).showForm?.form.fields).toMatchObject([
    { name: 'label' }, { defaultValue: [], helpText: expect.stringMatching(/deleted/) }, { defaultValue: markdown },
  ]);
  expect(await configureSave(first)).toEqual({ showToast: expect.stringMatching(/no longer available/) });
});

it('explains how to configure a community without post flairs', async () => {
  templates.mockResolvedValue([]);
  expect(await configure()).toEqual({ showToast: expect.stringMatching(/Create a post flair/) });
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
  const choice = option(await configure(), 'pair', 'Notice');
  redis.watch.mockResolvedValue({ multi: vi.fn(), hDel: vi.fn(), exec: vi.fn().mockResolvedValue([]) });
  expect(await configureManage({ pair: [choice], remove: true })).toEqual({
    showToast: expect.stringMatching(/changed/),
  });
  expect(await listPairs()).toHaveLength(1);
});
