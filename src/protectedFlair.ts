import { context, reddit, redis, scheduler, type Post } from '@devvit/web/server';
import type { T3 } from '@devvit/web/shared';
import { tryLockPost } from './postLock';

type SavedFlair = { templateId: string; text: string };
const protectionKey = (postId: T3) => `protected-flair:${postId}`;
export const flairLockKey = (postId: T3) => `flair-lock:${postId}`;

function matches(flair: Post['flair'], saved: SavedFlair): boolean {
  return flair?.templateId === saved.templateId && (flair.text ?? '') === saved.text;
}

export async function applyProtectedFlair(postId: T3, templateId: string): Promise<string | undefined> {
  let saved: SavedFlair;
  try {
    await reddit.setPostFlair({ subredditName: context.subredditName, postId, flairTemplateId: templateId });
    // The SDK discards Reddit's flair validation errors. Read back what Reddit applied.
    const { flair } = await reddit.getPostById(postId);
    if (flair?.templateId !== templateId) {
      return 'The post does not show the selected flair. No comment was sent. Check the post before reopening.';
    }
    saved = { templateId, text: flair.text ?? '' };
  } catch {
    return 'Reddit did not confirm the flair change. No comment was sent. Check the post before reopening.';
  }
  try {
    if (await redis.set(protectionKey(postId), JSON.stringify(saved)) !== 'OK') {
      throw new Error('Redis did not confirm the protected flair');
    }
  } catch (error) {
    console.error('Could not save flair protection', postId, error);
    return 'Flair applied, but protection could not be saved. Reopen Apply to retry. No comment was sent.';
  }
}

export async function restoreProtectedFlair(postId: T3): Promise<void> {
  const key = protectionKey(postId);
  const lockKey = flairLockKey(postId);
  // A first Apply can have the flair lock before it has saved its selection.
  const [saved, inProgress] = await redis.mGet([key, lockKey]);
  if (!saved && !inProgress) return;

  const lock = await tryLockPost(lockKey);
  if (!lock) {
    await scheduler.runJob({ name: 'restoreFlair', data: { postId }, runAt: new Date(Date.now() + 10_000) });
    return;
  }
  try {
    const record = await redis.get(key);
    if (!record) return;
    const target: SavedFlair = JSON.parse(record);
    const post = await reddit.getPostById(postId);
    if (post.subredditId !== context.subredditId || matches(post.flair, target)) return;
    if (!await lock.isHeld()) throw new Error(`Flair update lock expired on ${postId}`);
    await reddit.setPostFlair({ subredditName: context.subredditName, postId, flairTemplateId: target.templateId, text: target.text });
    if (!matches((await reddit.getPostById(postId)).flair, target)) {
      throw new Error(`Reddit did not confirm the restored flair on ${postId}`);
    }
  } finally {
    await lock.release();
  }
}
