import { randomUUID } from 'node:crypto';
import { redis } from '@devvit/web/server';
import type { T3 } from '@devvit/web/shared';

export async function tryLockPost(postId: T3) {
  const key = `apply-lock:${postId}`;
  const owner = randomUUID();
  const acquired = await redis.set(key, owner, { nx: true, expiration: new Date(Date.now() + 5 * 60_000) });
  if (acquired !== 'OK') return;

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
