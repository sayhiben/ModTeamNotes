import { vi } from 'vitest';

const strings = new Map<string, { value: string; expiresAt: number }>();
const hashes = new Map<string, Record<string, string>>();
const versions = new Map<string, number>();

export function resetRedis() {
  strings.clear();
  hashes.clear();
  versions.clear();
}

function changed(key: string) {
  versions.set(key, (versions.get(key) ?? 0) + 1);
}

function get(key: string) {
  const entry = strings.get(key);
  if (entry && entry.expiresAt <= Date.now()) {
    strings.delete(key);
    changed(key);
    return undefined;
  }
  return entry?.value;
}

function version(key: string) {
  get(key); // Expiration is a change to a watched key.
  return versions.get(key) ?? 0;
}

type SetOptions = { nx?: boolean; xx?: boolean; expiration?: Date };

export const redis = {
  get: vi.fn(get),
  del: vi.fn(async (key: string) => {
    if (!strings.delete(key)) return 0;
    changed(key);
    return 1;
  }),
  set: vi.fn(async (key: string, value: string, options: SetOptions = {}) => {
    const exists = get(key) !== undefined;
    if ((options.nx && exists) || (options.xx && !exists)) return '';
    strings.set(key, { value, expiresAt: options.expiration?.getTime() ?? Infinity });
    changed(key);
    return 'OK';
  }),
  hGet: vi.fn(async (key: string, id: string) => hashes.get(key)?.[id]),
  hGetAll: vi.fn(async (key: string) => ({ ...hashes.get(key) })),
  watch: vi.fn((...keys: string[]) => {
    const watched = new Map(keys.map(key => [key, version(key)]));
    const writes: (() => number)[] = [];
    return {
      multi() {},
      unwatch() { watched.clear(); },
      del(key: string) {
        writes.push(() => {
          if (!strings.delete(key)) return 0;
          changed(key);
          return 1;
        });
      },
      hSet(key: string, fields: Record<string, string>) {
        writes.push(() => {
          const rows = hashes.get(key) ?? {};
          const added = Object.keys(fields).filter(id => !Object.hasOwn(rows, id)).length;
          hashes.set(key, Object.assign(rows, fields));
          changed(key);
          return added;
        });
      },
      hDel(key: string, [id]: [string]) {
        writes.push(() => {
          const rows = hashes.get(key);
          if (!rows || !Object.hasOwn(rows, id)) return 0;
          delete rows[id];
          changed(key);
          return 1;
        });
      },
      exec() {
        for (const [key, before] of watched) {
          if (version(key) !== before) return [];
        }
        return writes.map(write => write());
      },
    };
  }),
};
