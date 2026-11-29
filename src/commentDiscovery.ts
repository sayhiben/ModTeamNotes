import type { WrappedRedditObject } from '@devvit/protos/types/devvit/plugin/redditapi/common/common_msg.js';
import { ListingsDefinition, type Listings } from '@devvit/protos/types/devvit/plugin/redditapi/listings/listings_svc.js';
import { UsersDefinition, type Users } from '@devvit/protos/types/devvit/plugin/redditapi/users/users_svc.js';
import { getDevvitConfig } from '@devvit/shared-types/server/get-devvit-config.js';
import { context } from '@devvit/web/server';
import { isT1, type T3 } from '@devvit/web/shared';

const threadLimit = 25;
const historyLimit = 100;

function visibleRoot(thing: WrappedRedditObject, postId: T3) {
  const { data } = thing;
  return thing.kind === 't1' && data?.parentId === postId && data.linkId === postId && !data.removed && !data.spam;
}

function commentId({ data }: WrappedRedditObject) {
  const id = data?.name || (data?.id && `t1_${data.id}`);
  if (!isT1(id)) throw new Error('Missing Reddit comment ID');
  return id;
}

function authoredByApp(thing: WrappedRedditObject) {
  return thing.data?.author?.toLowerCase() === context.appSlug.toLowerCase();
}

export async function readTopPage(postId: T3, pinOnly = false) {
  const listings = getDevvitConfig().use<Listings>(ListingsDefinition);
  const limit = pinOnly ? 1 : threadLimit;
  const response = await listings.Comments({
    article: postId.slice(3), depth: 1, sort: 'top', limit,
  }, context.metadata);
  const children = response.listings[1]?.data?.children;
  if (!children) throw new Error('Missing Reddit comment listing');
  const roots = children.filter(thing => visibleRoot(thing, postId));
  const pin = roots.find(thing => thing.data?.stickied);
  const candidate = roots.find(authoredByApp);
  return {
    pin: pin && { id: commentId(pin), ours: authoredByApp(pin) },
    candidate: candidate && commentId(candidate),
    hasMore: children.length >= limit || children.some(thing =>
      thing.kind === 'more' && (!thing.data?.parentId || thing.data.parentId === postId)),
    postCreated: response.listings[0]?.data?.children[0]?.data?.createdUtc,
  };
}

// One author-filtered page can cover the entire lifetime of a newer post.
export async function recentAppComment(postId: T3, postCreated: number | undefined) {
  const users = getDevvitConfig().use<Users>(UsersDefinition);
  const { data } = await users.UserWhere({
    username: context.appSlug, where: 'comments', sort: 'new', limit: historyLimit,
  }, context.metadata);
  if (!data) throw new Error('Missing app comment history');
  const candidate = data.children.find(thing => visibleRoot(thing, postId) && authoredByApp(thing));
  const coversPost = postCreated !== undefined && data.children.some(({ data: comment }) =>
    comment?.createdUtc !== undefined && comment.createdUtc > 0 && comment.createdUtc < postCreated);
  return {
    id: candidate && commentId(candidate),
    complete: coversPost || (!data.after && data.children.length < historyLimit),
  };
}
