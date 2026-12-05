import { beforeEach, expect, it, vi } from 'vitest';
import manifest from '../devvit.json';
import { tryLockPost } from '../src/postLock';
import { app } from '../src/routes';
import { redis, resetRedis } from './redis';

const sdk = vi.hoisted(() => ({
  context: { subredditName: 'example', subredditId: 't5_sub' },
  reddit: { getPostById: vi.fn(), setPostFlair: vi.fn() },
}));
vi.mock('@devvit/web/server', async () => ({ ...sdk, redis: (await import('./redis')).redis }));

const postId = 't3_abc';
const key = 'protected-flair:' + postId;
const notice = { templateId: 'notice', text: 'Moderator notice' };
const news = { templateId: 'news', text: 'News' };
type Flair = typeof notice | undefined;
let liveFlair: Flair;

function deliver(linkFlair: Flair, author?: { name: string }, id: string = postId) {
  return app.request(manifest.triggers.onPostFlairUpdate, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'PostFlairUpdate', post: { id, linkFlair }, author }),
  });
}

beforeEach(async () => {
  resetRedis();
  vi.resetAllMocks();
  await redis.set(key, JSON.stringify(notice));
  liveFlair = news;
  sdk.reddit.getPostById.mockImplementation(async () => ({ subredditId: 't5_sub', flair: liveFlair }));
  sdk.reddit.setPostFlair.mockImplementation(async ({ flairTemplateId, text }) => {
    liveFlair = { templateId: flairTemplateId, text };
  });
});

it.each([
  ['another template', news], ['cleared flair', undefined], ['edited text', { ...notice, text: 'Changed' }],
] as const)('restores %s once across duplicate and anonymous deliveries', async (_, changed) => {
  liveFlair = changed;
  expect((await deliver(changed)).status).toBe(200);
  expect((await deliver(changed)).status).toBe(200);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledExactlyOnceWith({
    subredditName: 'example', postId, flairTemplateId: notice.templateId, text: notice.text,
  });
  expect(liveFlair).toEqual(notice);
});

it('keeps the latest Apply when a delayed moderator event matches a newer author edit', async () => {
  const latest = { templateId: 'update', text: 'Moderator update' };
  await redis.set(key, JSON.stringify(latest));
  liveFlair = news;
  expect((await deliver(news, { name: 'moderator' })).status).toBe(200);
  expect(liveFlair).toEqual(latest);
  expect(await redis.get(key)).toBe(JSON.stringify(latest));
  await deliver(news, { name: 'reader' });
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledOnce();
});

it('uses live flair even when the event snapshot already matches the saved selection', async () => {
  expect((await deliver(notice)).status).toBe(200);
  expect(liveFlair).toEqual(notice);
});

it('skips unrelated posts and leaves an already restored post alone', async () => {
  await deliver(news, undefined, 't3_other');
  expect(sdk.reddit.getPostById).not.toHaveBeenCalled();
  liveFlair = notice;
  await deliver(news);
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
});

it('surfaces an unconfirmed restoration and keeps the protection record', async () => {
  sdk.reddit.setPostFlair.mockResolvedValueOnce(undefined);
  expect((await deliver(news)).status).toBe(503);
  expect(await redis.get(key)).toBe(JSON.stringify(notice));
});

it('skips a busy post and restores the saved flair on the next event', async () => {
  const lock = (await tryLockPost(postId))!;
  expect((await deliver(news)).status).toBe(200);
  expect(sdk.reddit.getPostById).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();

  await lock.release();
  expect((await deliver(news)).status).toBe(200);
  expect(liveFlair).toEqual(notice);
});
