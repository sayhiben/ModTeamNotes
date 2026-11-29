import { context, reddit, redis, type Comment } from '@devvit/web/server';
import { isT1, type T1, type T3, type UiResponse } from '@devvit/web/shared';
import { readTopPage, recentAppComment } from './commentDiscovery';

const commentKey = (postId: T3) => `managed-comment:${postId}`;

function isAppComment(comment: Comment, postId: T3): boolean {
  return comment.postId === postId && comment.parentId === postId &&
    !comment.removed && !comment.spam &&
    comment.authorName.toLowerCase() === context.appSlug.toLowerCase();
}

async function getAppComment(postId: T3, id: T1): Promise<Comment | undefined> {
  try {
    const comment = await reddit.getCommentById(id);
    return isAppComment(comment, postId) ? comment : undefined;
  } catch (error) {
    // Devvit 0.15.6 uses this error for an empty /api/info response.
    if (error instanceof Error && error.message === 'not found') return undefined;
    throw error;
  }
}

// A permalink is only used to extract the ID. getAppComment verifies the actual
// post, parent, author, and moderation state with Reddit before adopting it.
function parseCommentId(reference: string): T1 | undefined {
  const plain = /^(?:t1_)?([a-z0-9]+)$/i.exec(reference);
  if (plain) return `t1_${plain[1]!.toLowerCase()}`;
  try {
    const url = new URL(reference);
    if (url.protocol !== 'https:' || !/(^|\.)reddit\.com$/i.test(url.hostname)) return;
    const match = /^(?:\/r\/[^/]+)?\/comments\/[a-z0-9]+\/[^/]+\/([a-z0-9]+)\/?$/i.exec(url.pathname);
    if (match) return `t1_${match[1]!.toLowerCase()}`;
  } catch {
    return;
  }
}

type Lookup = { comment?: Comment } | { showToast: string } | { recovery: string };

/** Called under the post lock, before changing the flair. */
export async function findManagedComment(postId: T3, reference: string, confirmCreate: boolean): Promise<Lookup> {
  const saved = await redis.get(commentKey(postId));
  const known = isT1(saved) ? await getAppComment(postId, saved) : undefined;
  if (known?.stickied) return { comment: known };

  const head = await readTopPage(postId, Boolean(known));
  if (head.pin && !head.pin.ours) {
    return { showToast: 'Another account has a pinned comment here. Unpin it before applying this pair.' };
  }
  if (known && !head.pin) return { comment: known };
  let id = head.pin?.id ?? head.candidate;
  let complete = !head.hasMore;
  if (!id && reference) {
    const supplied = parseCommentId(reference);
    const comment = supplied && await getAppComment(postId, supplied);
    if (comment) return { comment };
    return { recovery: 'Enter a full permalink or ID for a visible top-level comment by this app on this post.' };
  }
  if (!id && (!complete || saved === 'creating')) {
    const history = await recentAppComment(postId, head.postCreated);
    id = history.id;
    complete ||= history.complete;
  }
  if (id) {
    const comment = id === known?.id ? known : await getAppComment(postId, id);
    if (comment) return { comment };
    return { showToast: 'The comment changed during lookup. Reopen the action to check again.' };
  }
  if (saved === 'creating') {
    return { showToast: 'A recent comment submission is unconfirmed. Check the post and try again in a few minutes.' };
  }
  if (!complete && !confirmCreate) {
    return { recovery: 'Reddit’s recent results may omit an older app comment. Enter its permalink or ID, or confirm you checked the post before creating a new one.' };
  }
  return {};
}

export async function updatePinnedComment(postId: T3, markdown: string, existing?: Comment): Promise<UiResponse> {
  let comment = existing;
  try {
    if (!comment) {
      // The Reddit submission and Redis write cannot be atomic. On an ambiguous
      // response, allow time for Reddit's listing to reveal an accepted comment.
      await redis.set(commentKey(postId), 'creating', { expiration: new Date(Date.now() + 5 * 60_000) });
      try {
        comment = await reddit.submitComment({ id: postId, text: markdown, runAs: 'APP' });
      } catch (error) {
        // Only this SDK error confirms that Reddit returned JSON validation errors.
        if (!(error instanceof Error && error.message === 'failed to reply to comment')) throw error;
        await redis.del(commentKey(postId));
        return { showToast: 'Flair applied. Reddit rejected the comment. Check the pair and reopen the action to retry.' };
      }
    }
    // Remember the ID before editing or pinning, so either operation is retryable.
    await redis.set(commentKey(postId), comment.id);
    if (existing && comment.body !== markdown) await comment.edit({ text: markdown });
    const { pin } = await readTopPage(postId, true);
    if (pin && pin.id !== comment.id) {
      return { showToast: 'Flair applied. Another comment was pinned during this action. Its pin was preserved.' };
    }
    if (!pin) await comment.distinguish(true);
    if (pin || comment.stickied) return { showToast: 'Flair applied and pinned app comment is up to date.' };
  } catch (error) {
    console.error('Could not update the pinned app comment', postId, error);
  }
  return { showToast: 'Flair applied. The app could not confirm the pinned comment. Reopen the action to retry.' };
}
