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

async function editorRole(author: OnPostFlairUpdateRequest['author']): Promise<'app' | 'moderator' | 'other'> {
  if (!author) return 'other';
  try {
    const id = isT2(author.id) ? author.id : undefined;
    let username = author.name;
    if (!username || !/^[\w-]+$/.test(username)) {
      if (!id) return 'other';
      username = (await reddit.getUserById(id))?.username ?? '';
    }
    if (!username) return 'other';
    if (username.toLowerCase() === context.appSlug.toLowerCase()) return 'app';
    const moderators = await reddit.getModerators({ subredditName: context.subredditName, username }).all();
    return moderators.some(mod => mod.username.toLowerCase() === username.toLowerCase() && (!id || mod.id === id))
      ? 'moderator' : 'other';
  } catch (error) {
    console.warn('Could not verify the flair editor as a moderator', error);
    return 'other';
  }
}

export async function handleFlairUpdate({ post, author }: OnPostFlairUpdateRequest): Promise<void> {
  const postId = post?.id;
  if (!isT3(postId) || author?.name?.toLowerCase() === context.appSlug.toLowerCase()) return;
  const key = protectionKey(postId);
  // A first Apply may still be recording its selection when Reddit sends an event.
  if (!await redis.get(key) && !await redis.get(postLockKey(postId))) return;

  const lock = await tryLockPost(postId, 5);
  if (!lock) throw new Error(`Flair update is busy on ${postId}`);
  try {
    const saved = await redis.get(key);
    if (!saved) return;
    const protectedFlair: { templateId: string; text: string } = JSON.parse(saved);
    const changedFlair = post?.linkFlair;
    if (sameFlair(changedFlair, protectedFlair)) return;

    const editor = await editorRole(author);
    if (editor === 'app') return;
    // A delayed event must still describe the live post before we act on its editor's identity.
    const current = await reddit.getPostById(postId);
    if (current.subredditId !== context.subredditId || !sameFlair(current.flair, changedFlair)) return;
    if (!await lock.isHeld()) throw new Error(`Flair update lock expired on ${postId}`);
    if (editor === 'moderator') {
      await redis.del(key);
      return;
    }

    await reddit.setPostFlair({ subredditName: context.subredditName, postId, flairTemplateId: protectedFlair.templateId, text: protectedFlair.text });
    if (!sameFlair((await reddit.getPostById(postId)).flair, protectedFlair)) {
      throw new Error(`Reddit did not confirm the restored flair on ${postId}`);
    }
  } finally {
    await lock.release();
  }
}
