import { randomUUID } from 'node:crypto';
import { redis } from '@devvit/web/server';
import type { T3 } from '@devvit/web/shared';

export const postLockKey = (postId: T3) => `apply-lock:${postId}`;

export async function tryLockPost(postId: T3, retries = 0) {
  const key = postLockKey(postId);
  const owner = randomUUID();
  for (let attempt = 0; ; attempt++) {
    const acquired = await redis.set(key, owner, { nx: true, expiration: new Date(Date.now() + 5 * 60_000) });
    if (acquired === 'OK') break;
    if (attempt >= retries) return;
    await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
  }

  const isHeld = async () => await redis.get(key) === owner;
  return {
    isHeld,
    async release() {
      try {
        const txn = await redis.watch(key);
        if (!await isHeld()) {
          await txn.unwatch();
          return;
        }
        await txn.multi();
        await txn.del(key);
        await txn.exec();
      } catch (error) {
        console.error('Could not release the flair and comment lock', key, error);
      }
    },
  };
}
