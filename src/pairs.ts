import { randomUUID } from 'node:crypto';
import { context, redis } from '@devvit/web/server';

export type Pair = {
  id: string;
  label: string;
  flairTemplateId: string;
  markdown: string;
  revision: string;
};

function pairsKey(): string {
  return `pairs:${context.subredditId}`;
}

function draftKey(id: string): string {
  return `pair-draft:${context.subredditId}:${id}`;
}

export async function openDraft(existingId?: string): Promise<string | undefined> {
  const id = existingId ?? randomUUID();
  // A name conflict can renew an open draft, but a consumed draft stays closed.
  const result = await redis.set(draftKey(id), '1', {
    ...(existingId ? { xx: true } : { nx: true }), expiration: new Date(Date.now() + 15 * 60_000),
  });
  return result === 'OK' ? id : undefined;
}

async function readPairs(): Promise<Pair[]> {
  const rows = await redis.hGetAll(pairsKey());
  return Object.values(rows).map((row): Pair => JSON.parse(row));
}

export async function listPairs(): Promise<Pair[]> {
  const pairs = await readPairs();
  return pairs.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export async function getPair(id: string): Promise<Pair | undefined> {
  const row = await redis.hGet(pairsKey(), id);
  return row ? JSON.parse(row) : undefined;
}

export async function savePair(pair: Pair): Promise<'saved' | 'stale' | 'duplicate-name'> {
  const key = pairsKey();
  const draft = pair.revision === 'draft' ? draftKey(pair.id) : undefined;
  // Names are unique across rows, so concurrent saves must watch the whole hash.
  const txn = draft ? await redis.watch(key, draft) : await redis.watch(key);
  const pairs = await readPairs();
  const current = pairs.find(({ id }) => id === pair.id);
  const expected = draft ? undefined : pair.revision;
  if (current?.revision !== expected || (draft && await redis.get(draft) !== '1')) {
    await txn.unwatch();
    return 'stale';
  }
  const name = pair.label.toLowerCase();
  if (pairs.some(({ id, label }) => id !== pair.id && label.toLowerCase() === name)) {
    await txn.unwatch();
    return 'duplicate-name';
  }

  await txn.multi();
  await txn.hSet(key, { [pair.id]: JSON.stringify({ ...pair, revision: randomUUID() }) });
  if (draft) await txn.del(draft);
  const [written] = await txn.exec();
  // HSET returns 1 for a new field and 0 for an update.
  return typeof written === 'number' ? 'saved' : 'stale';
}

export async function deletePair(id: string, revision: string): Promise<string | undefined> {
  const key = pairsKey();
  const txn = await redis.watch(key);
  const current = await getPair(id);
  if (current?.revision !== revision) {
    await txn.unwatch();
    return undefined;
  }
  await txn.multi();
  await txn.hDel(key, [id]);
  const [deleted] = await txn.exec();
  return deleted === 1 ? current.label : undefined;
}
