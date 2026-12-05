import { context, reddit, redis } from '@devvit/web/server';
import { isT2, isT3, type OnPostFlairUpdateRequest, type T3 } from '@devvit/web/shared';
import { postLockKey, tryLockPost } from './postLock';

type Flair = { templateId?: string | undefined; text?: string | undefined };
const protectionKey = (postId: T3) => `protected-flair:${postId}`;

function sameFlair(a: Flair | undefined, b: Flair | undefined): boolean {
  return (a?.templateId ?? '') === (b?.templateId ?? '') && (a?.text ?? '') === (b?.text ?? '');
}

export async function rememberFlair(postId: T3, templateId: string, text: string): Promise<void> {
  if (await redis.set(protectionKey(postId), JSON.stringify({ templateId, text })) !== 'OK') {
    throw new Error('Redis did not confirm the protected flair');
  }
}

export async function handleFlairUpdate({ post, author }: OnPostFlairUpdateRequest): Promise<void> {
  const postId = post?.id;
  if (!isT3(postId) || !author || author.name?.toLowerCase() === context.appSlug.toLowerCase()) return;
  const key = protectionKey(postId);
  // A first Apply may still be recording its selection when Reddit sends an event.
  if (!await redis.get(key) && !await redis.get(postLockKey(postId))) return;

  const username = author.name || (isT2(author.id) && (await reddit.getUserById(author.id))?.username);
  if (!username || !/^[\w-]+$/.test(username) || username.toLowerCase() === context.appSlug.toLowerCase()) return;
  const lock = await tryLockPost(postId, 5);
  if (!lock) throw new Error(`Flair update is busy on ${postId}`);
  try {
    const saved = await redis.get(key);
    if (!saved) return;
    const protectedFlair: { templateId: string; text: string } = JSON.parse(saved);
    const changedFlair = post?.linkFlair;
    if (sameFlair(changedFlair, protectedFlair)) return;

    const subredditName = context.subredditName;
    const moderators = await reddit.getModerators({ subredditName, username }).all();
    // A delayed event must still describe the live post before we act on its editor's identity.
    const current = await reddit.getPostById(postId);
    if (current.subredditId !== context.subredditId || !sameFlair(current.flair, changedFlair)) return;
    if (!await lock.isHeld()) throw new Error(`Flair update lock expired on ${postId}`);
    if (moderators.some(mod => mod.username.toLowerCase() === username.toLowerCase())) {
      await redis.del(key);
      return;
    }

    await reddit.setPostFlair({ subredditName, postId, flairTemplateId: protectedFlair.templateId, text: protectedFlair.text });
    if (!sameFlair((await reddit.getPostById(postId)).flair, protectedFlair)) {
      throw new Error(`Reddit did not confirm the restored flair on ${postId}`);
    }
  } finally {
    await lock.release();
  }
}
