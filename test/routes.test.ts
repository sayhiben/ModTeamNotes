import { randomUUID } from 'node:crypto';
import type { MenuItemRequest, UiResponse } from '@devvit/web/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import manifest from '../devvit.json';
import { app } from '../src/routes';
import { option } from './form';
import { redis, resetRedis } from './redis';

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
}));
vi.mock('@devvit/web/server', async () => ({ ...sdk, redis: (await import('./redis')).redis }));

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

function subredditMenu(label: string) {
  const item = manifest.menu.items.find(item => item.label === label && item.location === 'subreddit');
  if (!item || item.forUserType !== 'moderator') throw new Error(`Missing moderator menu item: ${label}`);
  return request(item.endpoint, communityMenu);
}

async function addPair(label: string, markdown: string) {
  const form = await subredditMenu('Add flair and comment pair');
  expect(form.showForm?.name).toBe('savePair');
  expect(form.showForm?.form).toMatchObject({ title: 'Add flair and comment pair', acceptLabel: 'Save pair' });
  const saved = await request(manifest.forms.savePair, { label, flair: [option(form, 'flair', 'News')], markdown });
  expect(saved.showToast).toBe(`Saved “${label}”.`);
}

beforeEach(() => {
  vi.resetAllMocks();
  resetRedis();
  Object.assign(sdk.context, { userId: 't2_mod', username: 'mod', postId: undefined });
  sdk.reddit.getModerators.mockReturnValue({ all: async () => [{ id: 't2_mod', moderatorInfo: { modPermissions: ['all'] } }] });
  sdk.reddit.getPostFlairTemplates.mockResolvedValue([{ id: 'flair', text: 'News' }]);
  sdk.reddit.getPostById.mockResolvedValue({ flair: { templateId: 'flair' } });
  sdk.reddit.getComments.mockReturnValue([]);
  sdk.reddit.submitComment.mockImplementation(async () => ({
    id: 't1_bot', stickied: false, locked: false,
    async lock(this: { locked: boolean }) { this.locked = true; },
    async distinguish(this: { stickied: boolean }, pin: boolean) { this.stickied = pin; },
  }));
});

it.each(endpoints)('requires moderator membership for %s', async (endpoint) => {
  sdk.reddit.getModerators.mockReturnValue({ all: async () => [{ id: 't2_someoneelse' }] });
  const result = await request(endpoint, {
    ...postMenu, userId: 't2_someoneelse', username: 'anothermod', subredditName: 'elsewhere',
  });
  expect(result.showToast).toMatch(/only moderators/i);
  expect(sdk.reddit.getModerators).toHaveBeenCalledWith({ subredditName: 'example', username: 'mod' });
  expect(redis.hGetAll).not.toHaveBeenCalled();
  expect(redis.watch).not.toHaveBeenCalled();
  expect(redis.set).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('rejects an anonymous request claiming to be a moderator', async () => {
  sdk.context.userId = undefined;
  expect((await request('/internal/menu/add', { ...communityMenu, userId: 't2_mod' })).showToast)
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
  expect(redis.get).not.toHaveBeenCalled();
  expect(redis.hGetAll).not.toHaveBeenCalled();
  expect(redis.set).not.toHaveBeenCalled();
  expect(redis.watch).not.toHaveBeenCalled();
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
  expect(manage.showForm?.name).toBe('editPair');
  expect(manage.showForm?.form).toMatchObject({
    acceptLabel: 'Open editor', fields: [{ label: 'Pair to edit', defaultValue: [] }],
  });
  const reopened = await request(manifest.forms.editPair, { pair: [option(manage, 'pair', 'Update')] });
  expect(reopened.showForm?.name).toBe('savePair');
  expect(reopened.showForm?.form).toMatchObject({
    title: 'Edit “Update”', acceptLabel: 'Save changes', fields: [
      { defaultValue: 'Update' }, { defaultValue: [option(reopened, 'flair', 'News')] }, { defaultValue: markdown },
    ],
  });
  const updatedMarkdown = markdown + 'Updated by a moderator.';
  await request(manifest.forms.savePair, {
    label: 'News update', flair: [option(reopened, 'flair', 'News')], markdown: updatedMarkdown,
  });

  sdk.context.postId = postMenu.targetId;
  const choose = await request('/internal/menu/apply', postMenu);
  expect(choose.showForm?.name).toBe('reviewPair');
  sdk.reddit.getPostFlairTemplates.mockResolvedValue([{ id: 'flair', text: 'News' }, { id: 'events', text: 'Events' }]);
  const selection = { pair: [option(choose, 'pair', 'News update')] };
  const review = await request(manifest.forms.reviewPair, selection);
  expect(review.showForm?.name).toBe('applyPair');
  expect(review.showForm?.form.fields).toMatchObject([
    { defaultValue: [option(review, 'flair', 'News')] }, { defaultValue: updatedMarkdown },
  ]);
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();

  const customMarkdown = '  **This post only**  \nMore details.\n';
  sdk.reddit.getPostById.mockResolvedValue({ flair: { templateId: 'events', text: 'Events' } });
  const result = await request(manifest.forms.applyPair, { flair: [option(review, 'flair', 'Events')], markdown: customMarkdown });
  expect(result.showToast).toMatch(/pinned app comment is up to date/i);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledWith({
    subredditName: 'example', postId: postMenu.targetId, flairTemplateId: 'events',
  });
  expect(sdk.reddit.submitComment).toHaveBeenCalledWith({ id: postMenu.targetId, text: customMarkdown, runAs: 'APP' });
  expect(JSON.parse((await redis.get('protected-flair:' + postMenu.targetId))!))
    .toEqual({ templateId: 'events', text: 'Events' });
  const next = await request(manifest.forms.reviewPair, selection);
  expect(next.showForm?.form.fields).toMatchObject([
    { defaultValue: [option(next, 'flair', 'News')] }, { defaultValue: updatedMarkdown },
  ]);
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
  expect(option(await request('/internal/menu/apply', postMenu), 'pair', 'Reminder')).toBeTruthy();
  expect((await request(manifest.forms.deletePair, { pairToDelete: [target] })).showToast).toBe('Deleted “Reminder”.');
  const remaining = await request('/internal/menu/apply', postMenu);
  expect(remaining.showForm?.name).toBe('applyPair');
  expect(remaining.showForm?.form).toMatchObject({
    title: 'Apply “Notice”', fields: [{ defaultValue: [option(remaining, 'flair', 'News')] }, { defaultValue: 'First' }],
  });
  const last = await subredditMenu('Delete flair and comment pair');
  expect(last.showForm?.form.fields[0]).toMatchObject({ defaultValue: [], options: [{ label: 'Notice' }] });
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('rejects Edit and Apply when opened on the wrong target', async () => {
  expect((await request('/internal/menu/edit', postMenu)).showToast).toMatch(/subreddit menu/);
  expect((await request('/internal/menu/edit', { ...communityMenu, targetId: 't5_other' })).showToast).toMatch(/subreddit menu/);
  expect((await request('/internal/menu/apply', communityMenu)).showToast).toMatch(/from the post/);
  expect(redis.hGetAll).not.toHaveBeenCalled();
});

it('refuses conflicting menu and form targets before reading pairs or changing a post', async () => {
  sdk.context.postId = 't3_other';
  expect((await request('/internal/menu/apply', postMenu)).showToast).toMatch(/from the post/i);
  const token = [postMenu.targetId, randomUUID(), randomUUID(), randomUUID()].join('|');
  expect((await request(manifest.forms.reviewPair, { pair: [token] })).showToast).toMatch(/reopen/i);
  const selected = { flair: [token + ':flair'], markdown: 'Notice', postId: postMenu.targetId };
  expect((await request(manifest.forms.applyPair, selected)).showToast).toMatch(/reopen/i);
  sdk.context.postId = undefined;
  expect((await request(manifest.forms.applyPair, selected)).showToast).toMatch(/reopen/i);
  expect(redis.hGetAll).not.toHaveBeenCalled();
  expect(redis.hGet).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});
