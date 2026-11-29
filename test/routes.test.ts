import { randomUUID } from 'node:crypto';
import type { MenuItemRequest, UiResponse } from '@devvit/web/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import manifest from '../devvit.json';
import { app } from '../src/routes';

const sdk = vi.hoisted(() => ({
  context: {
    userId: 't2_mod' as string | undefined,
    username: 'mod' as string | undefined,
    subredditId: 't5_abc', subredditName: 'example', appSlug: 'example-app',
    postId: undefined as string | undefined,
  },
  reddit: {
    getModerators: vi.fn(), getUserById: vi.fn(), getPostFlairTemplates: vi.fn(),
    setPostFlair: vi.fn(), getPostById: vi.fn(), getComments: vi.fn(), submitComment: vi.fn(),
  },
  redis: { hGetAll: vi.fn(), hGet: vi.fn(), watch: vi.fn(), set: vi.fn(), get: vi.fn() },
}));
vi.mock('@devvit/web/server', () => sdk);
vi.mock('@devvit/shared-types/server/get-devvit-config.js', () => ({
  getDevvitConfig: () => ({ use: () => ({ Comments: sdk.reddit.getComments }) }),
}));

const endpoints = [
  ...manifest.menu.items.map((item) => item.endpoint),
  ...Object.values(manifest.forms),
];
const postMenu = { location: 'post', targetId: 't3_abc' } satisfies MenuItemRequest;
const communityMenu = { location: 'subreddit', targetId: 't5_abc' } satisfies MenuItemRequest;

async function request(path: string, data: unknown): Promise<UiResponse> {
  const response = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
  expect(response.status).toBe(200);
  return response.json();
}

function option(response: UiResponse, name: string, label: string): string {
  const field = response.showForm?.form.fields.find((field) => field.type === 'select' && field.name === name);
  if (field?.type !== 'select') throw new Error(`Missing select field ${name}`);
  const selected = field.options.find((entry) => entry.label === label);
  if (!selected) throw new Error(`Missing option ${label}`);
  return selected.value;
}

function subredditMenu(label: string) {
  const item = manifest.menu.items.find(item => item.label === label && item.location === 'subreddit');
  if (!item || item.forUserType !== 'moderator') throw new Error(`Missing moderator menu item: ${label}`);
  return request(item.endpoint, communityMenu);
}

async function addPair(label: string, markdown: string) {
  const form = await subredditMenu('Add flair and comment pair');
  expect(form.showForm?.form).toMatchObject({ title: 'Add flair and comment pair', acceptLabel: 'Save pair' });
  const saved = await request(manifest.forms.editPair, { label, flair: [option(form, 'flair', 'News')], markdown });
  expect(saved.showToast).toBe(`Saved “${label}”.`);
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(sdk.context, { userId: 't2_mod', username: 'mod', postId: undefined });
  sdk.reddit.getModerators.mockReturnValue({ all: async () => [{ id: 't2_mod', moderatorInfo: { modPermissions: ['all'] } }] });
  sdk.reddit.getPostFlairTemplates.mockResolvedValue([{ id: 'flair', text: 'News' }]);
  sdk.reddit.getPostById.mockResolvedValue({ flair: { templateId: 'flair' } });
  sdk.reddit.getComments.mockResolvedValue({ listings: [{}, { data: { children: [] } }] });
  sdk.reddit.submitComment.mockImplementation(async () => ({
    id: 't1_bot', stickied: false,
    async distinguish(this: { stickied: boolean }, pin: boolean) { this.stickied = pin; },
  }));
  const strings = new Map<string, string>();
  const hashes: Record<string, Record<string, string>> = {};
  sdk.redis.hGetAll.mockImplementation((key: string) => hashes[key] ?? {});
  sdk.redis.hGet.mockImplementation((key: string, field: string) => hashes[key]?.[field]);
  sdk.redis.watch.mockImplementation(() => {
    const writes: (() => number)[] = [];
    return {
      multi: async () => {}, unwatch: async () => {},
      del: async (key: string) => { writes.push(() => Number(strings.delete(key))); },
      hSet: async (key: string, entries: Record<string, string>) => {
        writes.push(() => {
          Object.assign(hashes[key] ??= {}, entries);
          return Object.keys(entries).length;
        });
      },
      hDel: async (key: string, [id]: [string]) => {
        writes.push(() => Number(delete hashes[key]![id]));
      },
      exec: async () => writes.map((write) => write()),
    };
  });
  sdk.redis.get.mockImplementation((key: string) => strings.get(key));
  sdk.redis.set.mockImplementation((key: string, value: string) => { strings.set(key, value); return 'OK'; });
});

it.each(endpoints)('requires moderator membership for %s', async (endpoint) => {
  sdk.reddit.getModerators.mockReturnValue({ all: async () => [{ id: 't2_someoneelse' }] });
  const result = await request(endpoint, {
    ...postMenu, userId: 't2_someoneelse', username: 'anothermod', subredditName: 'elsewhere',
  });
  expect(result.showToast).toMatch(/only moderators/i);
  expect(sdk.reddit.getModerators).toHaveBeenCalledWith({ subredditName: 'example', username: 'mod' });
  expect(sdk.redis.hGetAll).not.toHaveBeenCalled();
  expect(sdk.redis.watch).not.toHaveBeenCalled();
  expect(sdk.redis.set).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('rejects an anonymous request claiming to be a moderator', async () => {
  sdk.context.userId = undefined;
  expect((await request('/internal/menu/configure', { ...communityMenu, userId: 't2_mod' })).showToast)
    .toMatch(/only moderators/i);
  expect(sdk.reddit.getModerators).not.toHaveBeenCalled();
});

it.each(endpoints)('enforces both permissions on %s using the matched moderator', async (endpoint) => {
  for (const permissions of [['mail'], ['flair'], ['posts'], []]) {
    sdk.reddit.getModerators.mockReturnValue({ all: async () => [
      { id: 't2_other', moderatorInfo: { modPermissions: ['all'] } },
      { id: 't2_mod', moderatorInfo: { modPermissions: permissions } },
    ] });
    expect((await request(endpoint, { ...postMenu, modPermissions: ['all'] })).showToast).toMatch(/requires both/i);
  }
  expect(sdk.redis.get).not.toHaveBeenCalled();
  expect(sdk.redis.hGetAll).not.toHaveBeenCalled();
  expect(sdk.redis.set).not.toHaveBeenCalled();
  expect(sdk.redis.watch).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

const authorizedRoles = [{ permissions: ['all'] }, { permissions: ['posts', 'flair'] }];
it.each(authorizedRoles)('routes menus and forms through an app comment with $permissions', async ({ permissions }) => {
  sdk.reddit.getModerators.mockReturnValue({ all: async () => [{ id: 't2_mod', moderatorInfo: { modPermissions: permissions } }] });
  sdk.context.username = undefined;
  sdk.reddit.getUserById.mockResolvedValue({ username: 'mod' });
  const markdown = '  **Breaking news**\n\n[Read more](/r/example).\n';
  await addPair('Update', markdown);
  expect(sdk.reddit.getUserById).toHaveBeenCalledWith('t2_mod');
  const single = await subredditMenu('Edit flair and comment pair');
  expect(single.showForm?.form).toMatchObject({ title: 'Edit “Update”', acceptLabel: 'Save changes' });

  await addPair('Reminder', 'Another comment');
  const manage = await subredditMenu('Edit flair and comment pair');
  expect(manage.showForm?.name).toBe('managePairs');
  expect(manage.showForm?.form).toMatchObject({
    acceptLabel: 'Open editor', fields: [{ label: 'Pair to edit', defaultValue: [] }],
  });
  const reopened = await request(manifest.forms.managePairs, { pair: [option(manage, 'pair', 'Update')] });
  expect(reopened.showForm?.form).toMatchObject({
    title: 'Edit “Update”', acceptLabel: 'Save changes', fields: [
      { defaultValue: 'Update' }, { defaultValue: [option(reopened, 'flair', 'News')] }, { defaultValue: markdown },
    ],
  });
  const updatedMarkdown = markdown + 'Updated by a moderator.';
  await request(manifest.forms.editPair, {
    label: 'News update', flair: [option(reopened, 'flair', 'News')], markdown: updatedMarkdown,
  });

  sdk.context.postId = postMenu.targetId;
  const choose = await request('/internal/menu/apply', postMenu);
  expect(choose.showForm?.name).toBe('applyPair');
  const result = await request(manifest.forms.applyPair, { pair: [option(choose, 'pair', 'News update')] });
  expect(result.showToast).toMatch(/pinned app comment is up to date/i);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledWith({
    subredditName: 'example', postId: postMenu.targetId, flairTemplateId: 'flair',
  });
  expect(sdk.reddit.submitComment).toHaveBeenCalledWith({ id: postMenu.targetId, text: updatedMarkdown, runAs: 'APP' });
});

it('requires an explicit named selection on Delete and removes only that pair from Apply', async () => {
  await addPair('Notice', 'First');
  await addPair('Reminder', 'Second');
  const form = await subredditMenu('Delete flair and comment pair');
  expect(form.showForm?.name).toBe('deletePair');
  expect(form.showForm?.form).toMatchObject({
    acceptLabel: 'Delete pair', cancelLabel: 'Cancel', fields: [
      { type: 'select', label: 'Pair to delete', required: true, defaultValue: [] },
    ],
  });
  const target = option(form, 'pairToDelete', 'Reminder');
  expect((await request(manifest.forms.deletePair, { pairToDelete: [] })).showToast).toMatch(/Select a saved pair/);
  expect((await request(manifest.forms.managePairs, { pair: [target], remove: true })).showToast)
    .toMatch(/Choose “Delete flair and comment pair”/);
  expect(option(await request('/internal/menu/apply', postMenu), 'pair', 'Reminder')).toBeTruthy();
  expect((await request(manifest.forms.deletePair, { pairToDelete: [target] })).showToast).toBe('Deleted “Reminder”.');
  expect((await request('/internal/menu/apply', postMenu)).showForm?.form.fields[0]).toMatchObject({
    options: [{ label: 'Notice' }],
  });
  const last = await subredditMenu('Delete flair and comment pair');
  expect(last.showForm?.form.fields[0]).toMatchObject({ defaultValue: [], options: [{ label: 'Notice' }] });
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('keeps the original Apply index and dispatches cached Edit and Apply menus by location', async () => {
  const slots = manifest.menu.items;
  expect(slots[1]?.endpoint).toBe('/internal/menu/apply');
  expect(slots[2]?.endpoint).toBe('/internal/menu/delete');
  await addPair('Notice', 'Moderator comment');
  for (const index of [1, 3]) {
    const path = slots[index]!.endpoint;
    expect((await request(path, postMenu)).showForm?.name).toBe('applyPair');
    expect((await request(path, communityMenu)).showForm?.name).toBe('editPair');
  }
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
});

it('refuses conflicting menu and form targets before reading pairs or changing a post', async () => {
  sdk.context.postId = 't3_other';
  expect((await request('/internal/menu/apply', postMenu)).showToast).toMatch(/from the post/i);
  const selected = {
    pair: [[postMenu.targetId, randomUUID(), randomUUID(), randomUUID()].join('|')],
    postId: postMenu.targetId,
  };
  expect((await request(manifest.forms.applyPair, selected)).showToast).toMatch(/reopen/i);
  sdk.context.postId = undefined;
  expect((await request(manifest.forms.applyPair, selected)).showToast).toMatch(/reopen/i);
  expect(sdk.redis.hGetAll).not.toHaveBeenCalled();
  expect(sdk.redis.hGet).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});
