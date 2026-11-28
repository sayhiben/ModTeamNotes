import { context, reddit, redis, type Comment } from '@devvit/web/server';
import { isT1, type T3, type UiResponse } from '@devvit/web/shared';

const commentKey = (postId: T3) => `managed-comment:${postId}`;

function isAppComment(comment: Comment, postId: T3): boolean {
  return comment.postId === postId && comment.parentId === postId &&
    !comment.removed && !comment.spam &&
    comment.authorName.toLowerCase() === context.appSlug.toLowerCase();
}

/** Called under the post lock, before changing the flair. */
export async function findManagedComment(postId: T3): Promise<{ comment?: Comment } | { showToast: string }> {
  const saved = await redis.get(commentKey(postId));
  let existing: Comment | undefined;
  if (isT1(saved)) {
    try {
      const found = await reddit.getCommentById(saved);
      if (isAppComment(found, postId)) {
        if (found.stickied) return { comment: found };
        existing = found;
      }
    } catch (error) {
      // Devvit 0.15.6 reports an empty Reddit /api/info lookup as "not found".
      // A transport error cannot establish that the previous comment is gone.
      if (!(error instanceof Error && error.message === 'not found')) throw error;
    }
  }

  // Recover comments from earlier versions and successful submissions whose response was lost.
  for await (const comment of reddit.getComments({ postId, depth: 1, sort: 'top', pageSize: 100 })) {
    if (comment.parentId !== postId || comment.postId !== postId || comment.removed || comment.spam) continue;
    const ours = isAppComment(comment, postId);
    if (comment.stickied) {
      if (!ours) return { showToast: 'Another account has a pinned comment here. Unpin it before applying this pair.' };
      existing = comment;
      break;
    }
    if (ours) existing ??= comment;
  }

  if (existing) return { comment: existing };
  if (saved === 'creating') {
    return { showToast: 'A recent comment submission is unconfirmed. Check the post and try again in a few minutes.' };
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
      comment = await reddit.submitComment({ id: postId, text: markdown, runAs: 'APP' });
    }
    // Remember the ID before editing or pinning, so either operation is retryable.
    await redis.set(commentKey(postId), comment.id);
    if (existing && comment.body !== markdown) await comment.edit({ text: markdown });
    if (!comment.stickied) await comment.distinguish(true);
    if (comment.stickied) return { showToast: 'Flair applied and pinned app comment is up to date.' };
  } catch (error) {
    console.error('Could not update the pinned app comment', postId, error);
  }
  return { showToast: 'Flair applied. The app could not confirm the pinned comment. Reopen the action to retry.' };
}
