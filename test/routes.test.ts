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

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(sdk.context, { userId: 't2_mod', username: 'mod', postId: undefined });
  sdk.reddit.getModerators.mockReturnValue({ all: async () => [{ id: 't2_mod' }] });
  sdk.reddit.getPostFlairTemplates.mockResolvedValue([{ id: 'flair', text: 'News' }]);
  sdk.reddit.getPostById.mockResolvedValue({ flair: { templateId: 'flair' } });
  sdk.reddit.getComments.mockReturnValue([]);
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

it('routes native menus and form submissions from configuration through an app comment', async () => {
  sdk.context.username = undefined;
  sdk.reddit.getUserById.mockResolvedValue({ username: 'mod' });
  const edit = await request('/internal/menu/configure', communityMenu);
  expect(edit.showForm?.name).toBe('editPair');
  expect(sdk.reddit.getUserById).toHaveBeenCalledWith('t2_mod');
  const markdown = '  **Breaking news**\n\n[Read more](/r/example).\n';
  await request(manifest.forms.editPair, { label: 'Update', flair: [option(edit, 'flair', 'News')], markdown });

  const manage = await request('/internal/menu/configure', communityMenu);
  expect(manage.showForm?.name).toBe('managePairs');
  const reopened = await request(manifest.forms.managePairs, { pair: [option(manage, 'pair', 'Update')], remove: false });
  expect(reopened.showForm?.name).toBe('editPair');

  sdk.context.postId = postMenu.targetId;
  const choose = await request('/internal/menu/apply', postMenu);
  expect(choose.showForm?.name).toBe('applyPair');
  const result = await request(manifest.forms.applyPair, { pair: [option(choose, 'pair', 'Update')] });
  expect(result.showToast).toMatch(/pinned app comment is up to date/i);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledWith({
    subredditName: 'example', postId: postMenu.targetId, flairTemplateId: 'flair',
  });
  expect(sdk.reddit.submitComment).toHaveBeenCalledWith({ id: postMenu.targetId, text: markdown, runAs: 'APP' });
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
