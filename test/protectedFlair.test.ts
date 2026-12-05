import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import manifest from '../devvit.json';
import { rememberFlair } from '../src/protectedFlair';
import { app } from '../src/routes';
import { redis, resetRedis } from './redis';

const sdk = vi.hoisted(() => ({
  context: { subredditName: 'example', subredditId: 't5_sub', appSlug: 'modteamnotes' },
  reddit: {
    getModerators: vi.fn(), getUserById: vi.fn(), getPostById: vi.fn(), setPostFlair: vi.fn(),
  },
}));
vi.mock('@devvit/web/server', async () => ({ ...sdk, redis: (await import('./redis')).redis }));

const postId = 't3_abc';
const protectedFlair = { templateId: 'notice', text: 'Moderator notice' };
const replacement = { templateId: 'news', text: 'News' };
type Flair = typeof replacement | undefined;
let liveFlair: Flair;
const member = { name: 'reader', id: 't2_member' };
const mod = { name: 'moderator', id: 't2_mod' };

function deliver(linkFlair: Flair, author: { name?: string; id?: string } | null = member, id: string = postId) {
  return app.request(manifest.triggers.onPostFlairUpdate, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'PostFlairUpdate', post: { id, authorId: mod.id, linkFlair }, author: author ?? undefined }),
  });
}

beforeEach(async () => {
  resetRedis();
  vi.resetAllMocks();
  await rememberFlair(postId, protectedFlair.templateId, protectedFlair.text);
  liveFlair = replacement;
  sdk.reddit.getModerators.mockImplementation(({ username }) => ({
    all: async () => username === mod.name ? [{ username: 'Moderator', id: mod.id }] : [],
  }));
  sdk.reddit.getPostById.mockImplementation(async () => ({ subredditId: 't5_sub', flair: liveFlair }));
  sdk.reddit.setPostFlair.mockImplementation(async ({ flairTemplateId, text }) => {
    liveFlair = { templateId: flairTemplateId, text };
  });
});

afterEach(() => vi.useRealTimers());

it.each([
  ['replacement', replacement], ['cleared', undefined], ['text edit', { ...protectedFlair, text: 'Changed' }],
] as const)('restores a member’s %s once, using the saved template and text', async (_, changed) => {
  liveFlair = changed;
  expect((await deliver(changed)).status).toBe(200);
  expect((await deliver(changed)).status).toBe(200);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledExactlyOnceWith({
    subredditName: 'example', postId, flairTemplateId: protectedFlair.templateId, text: protectedFlair.text,
  });
  expect(liveFlair).toEqual(protectedFlair);
});

it.each([replacement, undefined])('ends protection after a moderator changes or clears the flair', async changed => {
  liveFlair = changed;
  expect((await deliver(changed, mod)).status).toBe(200);
  liveFlair = replacement;
  await deliver(replacement);
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(await redis.get('protected-flair:' + postId)).toBeUndefined();
});

it('preserves a newer moderator selection when a member event arrives late', async () => {
  liveFlair = { templateId: 'transit', text: 'Transit' };
  await deliver(replacement);
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  await deliver(liveFlair, mod);
  expect(await redis.get('protected-flair:' + postId)).toBeUndefined();
});

it('ignores a stale moderator event after a pair is reapplied', async () => {
  await rememberFlair(postId, 'new', 'New default');
  liveFlair = { templateId: 'new', text: 'New default' };
  await deliver(replacement, mod);
  liveFlair = replacement;
  await deliver(replacement);
  expect(liveFlair).toEqual({ templateId: 'new', text: 'New default' });
});

it('ignores unrelated posts, own writes and unchanged flair even when the editor is missing', async () => {
  await deliver(replacement, null, 't3_other');
  await deliver(replacement, { name: 'ModTeamNotes' });
  await deliver(protectedFlair, null);
  expect(sdk.reddit.getModerators).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(await redis.get('protected-flair:' + postId)).toBeDefined();
});

it.each([
  ['missing editor', null, undefined],
  ['redacted editor', { name: '[deleted]' }, replacement],
  ['unresolvable ID', { id: 't2_unavailable' }, { ...protectedFlair, text: 'Edited' }],
] as const)('restores a changed or cleared flair for a %s and keeps protection active', async (_, author, changed) => {
  liveFlair = changed;
  expect((await deliver(changed, author)).status).toBe(200);
  expect(liveFlair).toEqual(protectedFlair);
  expect(await redis.get('protected-flair:' + postId)).toBeDefined();
  await deliver(changed, author);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledTimes(1);
  expect(sdk.reddit.getModerators).not.toHaveBeenCalled();
});

it('ignores a late anonymous edit when the live flair already changed again', async () => {
  liveFlair = { templateId: 'transit', text: 'Transit' };
  await deliver(undefined, null);
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(await redis.get('protected-flair:' + postId)).toBeDefined();
});

it.each([{ id: mod.id }, { name: '[deleted]', id: mod.id }])('respects a moderator verified by account ID', async author => {
  sdk.reddit.getUserById.mockResolvedValue({ username: mod.name });
  await deliver(replacement, author);
  expect(sdk.reddit.getUserById).toHaveBeenCalledWith(mod.id);
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(await redis.get('protected-flair:' + postId)).toBeUndefined();
});

it('requires the moderator account to match when the event supplies both name and ID', async () => {
  await deliver(replacement, { name: mod.name, id: member.id });
  expect(liveFlair).toEqual(protectedFlair);
  expect(await redis.get('protected-flair:' + postId)).toBeDefined();
});

it('restores the flair when moderator status cannot be confirmed', async () => {
  sdk.reddit.getModerators.mockImplementationOnce(() => { throw new Error('lookup unavailable'); });
  expect((await deliver(replacement, mod)).status).toBe(200);
  expect(liveFlair).toEqual(protectedFlair);
  expect(await redis.get('protected-flair:' + postId)).toBeDefined();
});

it('restores the flair even if the editor account lookup throws', async () => {
  sdk.reddit.getUserById.mockRejectedValueOnce(new Error('lookup unavailable'));
  expect((await deliver(replacement, { id: 't2_unknown' })).status).toBe(200);
  expect(liveFlair).toEqual(protectedFlair);
});

it('keeps protection and surfaces an unconfirmed restore', async () => {
  sdk.reddit.setPostFlair.mockResolvedValueOnce(undefined);
  expect((await deliver(replacement)).status).toBe(503);
  expect((await deliver(replacement)).status).toBe(200);
  expect(liveFlair).toEqual(protectedFlair);
});

it('keeps a busy Apply in control and respects its selection on redelivery', async () => {
  vi.useFakeTimers();
  await redis.set('apply-lock:' + postId, 'other-owner');
  const busy = deliver(replacement);
  await vi.runAllTimersAsync();
  expect((await busy).status).toBe(503);
  expect(await redis.get('apply-lock:' + postId)).toBe('other-owner');
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  await rememberFlair(postId, replacement.templateId, replacement.text);
  await redis.del('apply-lock:' + postId);
  expect((await deliver(replacement)).status).toBe(200);
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
});

it('waits for an in-flight Apply and then uses the newly protected flair', async () => {
  vi.useFakeTimers();
  await redis.set('apply-lock:' + postId, 'applying');
  const response = deliver(replacement);
  await vi.advanceTimersByTimeAsync(1);
  await rememberFlair(postId, 'new', 'New default');
  await redis.del('apply-lock:' + postId);
  await vi.runAllTimersAsync();
  expect((await response).status).toBe(200);
  expect(liveFlair).toEqual({ templateId: 'new', text: 'New default' });
});
