import type { WrappedRedditObject } from '@devvit/protos/types/devvit/plugin/redditapi/common/common_msg.js';
import { LinksAndCommentsDefinition, type LinksAndComments } from '@devvit/protos/types/devvit/plugin/redditapi/linksandcomments/linksandcomments_svc.js';
import { ListingsDefinition, type Listings } from '@devvit/protos/types/devvit/plugin/redditapi/listings/listings_svc.js';
import { getDevvitConfig } from '@devvit/shared-types/server/get-devvit-config.js';
import { context, redis } from '@devvit/web/server';
import { isT1, type T1, type T3 } from '@devvit/web/shared';

const pageSize = 100;
const maxBatches = 5;
type Checkpoint = { recoveringSubmission: boolean; remaining: T1[] };

function inspectPage(postId: T3, children: WrappedRedditObject[], includeMoreIds = false) {
  let pin: { id: T1; ours: boolean } | undefined;
  let candidate: T1 | undefined;
  const remaining: T1[] = [];
  for (const { kind, data } of children) {
    if (!data || data.parentId !== postId) continue;
    if (kind === 'more' && includeMoreIds) {
      for (const id of data.children ?? []) {
        if (typeof id !== 'string' || !id) throw new Error('Invalid comment continuation ID');
        remaining.push(isT1(id) ? id : `t1_${id}`);
      }
    } else if (kind === 't1' && data.linkId === postId && !data.removed && !data.spam) {
      const id = data.name || (data.id && `t1_${data.id}`);
      if (!isT1(id)) throw new Error('Missing comment ID');
      const ours = data.author?.toLowerCase() === context.appSlug.toLowerCase();
      if (data.stickied) pin = { id, ours };
      if (ours) candidate ??= id;
    }
  }
  return { pin, candidate, remaining };
}

// The high-level comment iterator hides Reddit's "more" IDs. Read one response at a
// time so a new invocation can resume without replaying the iterator from page one.
async function readTopPage(postId: T3, limit: number) {
  const listings = getDevvitConfig().use<Listings>(ListingsDefinition);
  const response = await listings.Comments({ article: postId.slice(3), depth: 1, sort: 'top', limit }, context.metadata);
  const children = response.listings[1]?.data?.children;
  if (!children) throw new Error('Missing Reddit comment listing');
  return inspectPage(postId, children, limit === pageSize);
}

export async function currentPin(postId: T3) {
  // Reddit puts the sticky first in top sort.
  return (await readTopPage(postId, 1)).pin;
}

export async function discoverComment(
  postId: T3, knownId: T1 | undefined, recoveringSubmission: boolean, deadline: number,
): Promise<{ id: T1 | undefined } | { showToast: string }> {
  const key = `comment-scan:${postId}`;
  const raw = await redis.get(key);
  const checkpoint: Checkpoint | undefined = raw ? JSON.parse(raw) : undefined;
  // After an ambiguous submit's grace period, start with a fresh listing. Its
  // delayed comment may never have appeared in the previous snapshot of IDs.
  const resume = checkpoint?.recoveringSubmission === recoveringSubmission ? checkpoint.remaining : undefined;
  const head = await readTopPage(postId, knownId || resume ? 1 : pageSize);
  const conflict = { showToast: 'Another account has a pinned comment here. Unpin it before applying this pair.' };
  if (head.pin && !head.pin.ours) return conflict;
  let id = head.pin?.id ?? knownId ?? head.candidate;
  let remaining = resume ?? head.remaining;
  const expiration = new Date(Date.now() + 24 * 60 * 60_000);
  for (let batch = 0; !id && remaining.length; batch++) {
    if (batch > 0 || !resume) {
      await redis.set(key, JSON.stringify({ recoveringSubmission, remaining }), { expiration });
    }
    if (batch === maxBatches || Date.now() >= deadline) {
      return { showToast: `Checking this thread for an earlier app comment. ${remaining.length} comments remain. Reopen Apply to continue.` };
    }
    const api = getDevvitConfig().use<LinksAndComments>(LinksAndCommentsDefinition);
    const response = await api.Info({ subreddits: [], thingIds: remaining.slice(0, pageSize) }, context.metadata);
    if (!response.data) throw new Error('Missing Reddit comment lookup');
    const page = inspectPage(postId, response.data.children);
    if (page.pin && !page.pin.ours) return conflict;
    id = page.pin?.id ?? page.candidate;
    remaining = remaining.slice(pageSize);
  }
  if (checkpoint || head.remaining.length) await redis.del(key);
  return { id };
}
