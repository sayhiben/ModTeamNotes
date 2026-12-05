import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { choosePair, reviewPair, submitPair } from '../src/apply';
import { app } from '../src/routes';
import manifest from '../devvit.json';
import { option } from './form';
import { redis, resetRedis } from './redis';

const sdk = vi.hoisted(() => ({
  context: { subredditName: 'example', subredditId: 't5_sub', appSlug: 'example-app' },
  reddit: {
    getPostFlairTemplates: vi.fn(), setPostFlair: vi.fn(), getPostById: vi.fn(),
    getComments: vi.fn(), submitComment: vi.fn(),
  },
}));
const pairs = vi.hoisted(() => ({ listPairs: vi.fn(), getPair: vi.fn() }));
vi.mock('@devvit/web/server', async () => ({ ...sdk, redis: (await import('./redis')).redis }));
vi.mock('../src/pairs', () => pairs);

const postId = 't3_abc';
const pair = {
  id: randomUUID(), revision: randomUUID(), label: 'Update',
  flairTemplateId: 'flair-1', markdown: '  **Update**\n\n[Details](/r/example)\n',
};
const second = { ...pair, id: randomUUID(), label: 'Transit', markdown: '**Transit update**' };

function makeComment(id: string, body: string, authorName = 'example-app') {
  return {
    postId, parentId: postId, id, body, authorName, stickied: false, locked: false, removed: false, spam: false,
    lock: vi.fn(async function (this: { locked: boolean }) { this.locked = true; }),
    edit: vi.fn(async function (this: { body: string }, options: { text: string }) { this.body = options.text; }),
    distinguish: vi.fn(async function (this: { stickied: boolean }, sticky: boolean) { this.stickied = sticky; }),
  };
}
const thread: ReturnType<typeof makeComment>[] = [];

function topComment() {
  const visible = thread.filter(c => !c.removed && !c.spam && c.parentId === postId);
  const first = visible.find(c => c.stickied) ?? visible[0];
  return first ? [first] : [];
}

async function picker() {
  const { showForm } = await choosePair(postId);
  expect(showForm?.name).toBe('reviewPair');
  const field = showForm?.form.fields[0];
  if (field?.type !== 'select') throw new Error('Expected pair selector');
  return field.options;
}

async function review(token: string) {
  const { showForm } = await reviewPair({ pair: [token] }, postId);
  expect(showForm?.name).toBe('applyPair');
  const [flair, markdown] = showForm!.form.fields;
  if (flair?.type !== 'select' || markdown?.type !== 'paragraph') throw new Error('Missing review fields');
  return { flair: flair.defaultValue!, markdown: markdown.defaultValue! };
}

async function select(index = 0) {
  return review((await picker())[index]!.value);
}

beforeEach(() => {
  vi.resetAllMocks();
  pairs.listPairs.mockResolvedValue([pair, second]);
  pairs.getPair.mockImplementation((id: string) => [pair, second].find(item => item.id === id));
  sdk.reddit.getPostFlairTemplates.mockResolvedValue([{ id: 'flair-1' }]);
  sdk.reddit.getPostById.mockResolvedValue({ flair: { templateId: pair.flairTemplateId } });
  thread.length = 0;
  resetRedis();
  sdk.reddit.getComments.mockImplementation(topComment);
  sdk.reddit.submitComment.mockImplementation(async ({ text }: { text: string }) => {
    const comment = makeComment('t1_' + thread.length, text);
    thread.push(comment);
    return comment;
  });
});

afterEach(() => { vi.useRealTimers(); });

it('shows the available pairs and applies exactly the selected one as the app', async () => {
  const options = await picker();
  expect(options.map(({ label }) => label)).toEqual(['Update', 'Transit']);
  const data = await review(options[1]!.value);
  expect(data.markdown).toBe(second.markdown);
  expect((await submitPair(data, postId)).showToast).toMatch(/pinned app comment is up to date/);
  const comment = thread[0]!;
  expect(comment).toMatchObject({ locked: true, stickied: true });
  expect(comment.lock).toHaveBeenCalledBefore(comment.distinguish);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledWith({
    subredditName: 'example', postId, flairTemplateId: second.flairTemplateId,
  });
  expect(sdk.reddit.submitComment).toHaveBeenCalledWith({ id: postId, text: second.markdown, runAs: 'APP' });
  expect(sdk.reddit.setPostFlair.mock.invocationCallOrder[0])
    .toBeLessThan(sdk.reddit.submitComment.mock.invocationCallOrder[0]!);
});

it('suppresses concurrent submissions and replays from the same picker', async () => {
  const options = await picker();
  const data = await review(options[0]!.value);
  await Promise.all([submitPair(data, postId), submitPair(data, postId)]);
  const changedSelection = await review(options[1]!.value);
  expect((await submitPair(changedSelection, postId)).showToast).toMatch(/already submitted/);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledTimes(1);
  expect(sdk.reddit.submitComment).toHaveBeenCalledTimes(1);
  const [key, value, opts] = redis.set.mock.calls.find(([key]) => key.startsWith('apply:'))!;
  expect(key).toMatch(/^apply:t3_abc:/);
  expect(value).toBe('1');
  expect(opts?.nx).toBe(true);
  expect(opts?.expiration?.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
});

it('keeps one pinned comment through A, B, A and an identical reapplication', async () => {
  for (const index of [0, 1, 0, 0]) await submitPair(await select(index), postId);
  expect(thread).toHaveLength(1);
  expect(thread[0]).toMatchObject({ body: pair.markdown, stickied: true });
  expect(thread[0]!.edit.mock.calls.map(([request]) => request.text)).toEqual([second.markdown, pair.markdown]);
  expect(thread[0]!.distinguish).toHaveBeenCalledTimes(1);
  expect(thread[0]!.lock).toHaveBeenCalledTimes(1);
  for (const [options] of sdk.reddit.getComments.mock.calls) {
    expect(options).toEqual({ postId, sort: 'top', depth: 1, pageSize: 1, limit: 1 });
  }
});

it('serializes separate pickers before either flair and comment can race', async () => {
  const [first, other] = await Promise.all([select(), select(1)]);
  const results = await Promise.all([submitPair(first, postId), submitPair(other, postId)]);
  expect(results.map(r => r.showToast)).toContainEqual(expect.stringMatching(/action is running/));
  expect(thread).toHaveLength(1);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledTimes(1);
});

it('restores an author edit during comment submission while a second Apply stays blocked', async () => {
  const original = { templateId: pair.flairTemplateId, text: 'Update' };
  let liveFlair = original;
  sdk.reddit.getPostById.mockImplementation(async () => ({ subredditId: 't5_sub', flair: liveFlair }));
  sdk.reddit.setPostFlair.mockImplementation(async ({ flairTemplateId, text }) => {
    liveFlair = { templateId: flairTemplateId, text: text ?? original.text };
  });
  const [first, secondForm] = await Promise.all([select(), select(1)]);
  const submitComment = sdk.reddit.submitComment.getMockImplementation()!;
  sdk.reddit.submitComment.mockImplementationOnce(async options => {
    liveFlair = { templateId: 'news', text: 'News' };
    const event = await app.request(manifest.triggers.onPostFlairUpdate, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'PostFlairUpdate', post: { id: postId, linkFlair: liveFlair } }),
    });
    expect(event.status).toBe(200);
    expect(liveFlair).toEqual(original);
    expect((await submitPair(secondForm, postId)).showToast).toMatch(/action is running/);
    return submitComment(options);
  });
  expect((await submitPair(first, postId)).showToast).toMatch(/up to date/);
  expect(sdk.reddit.submitComment).toHaveBeenCalledOnce();
});

it('aborts if another action took over during the pin lookup and leaves its lock intact', async () => {
  sdk.reddit.getComments.mockImplementationOnce(() => {
    void redis.set('apply-lock:' + postId, 'new-holder');
    return topComment();
  });
  expect((await submitPair(await select(), postId)).showToast).toMatch(/expired/);
  expect(await redis.get('apply-lock:' + postId)).toBe('new-holder');
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('keeps a replacement lock acquired between the ownership check and release', async () => {
  const watch = redis.watch.getMockImplementation()!;
  redis.watch.mockImplementation(key => {
    const txn = watch(key);
    if (key !== 'apply-lock:' + postId) return txn;
    return {
      ...txn,
      exec() {
        void redis.set(key, 'next-owner');
        return txn.exec();
      },
    };
  });

  expect((await submitPair(await select(), postId)).showToast).toMatch(/up to date/);
  expect(await redis.get('apply-lock:' + postId)).toBe('next-owner');
});

it('creates a fresh pin when the previous app comment was manually unpinned', async () => {
  await submitPair(await select(), postId);
  const old = thread[0]!;
  old.stickied = false;

  expect((await submitPair(await select(1), postId)).showToast).toMatch(/up to date/);
  expect(old).toMatchObject({ body: pair.markdown, stickied: false });
  expect(old.edit).not.toHaveBeenCalled();
  expect(old.distinguish).toHaveBeenCalledTimes(1);
  expect(thread.at(-1)).toMatchObject({ body: second.markdown, stickied: true });
  expect(sdk.reddit.submitComment).toHaveBeenCalledTimes(2);
});

it('prefers an existing app pin over an unpinned app reply', async () => {
  const old = makeComment('t1_old', 'old'), pinned = makeComment('t1_pin', 'pinned');
  pinned.stickied = true;
  thread.push(old, pinned);
  await submitPair(await select(), postId);
  expect(old.edit).not.toHaveBeenCalled();
  expect(old.lock).not.toHaveBeenCalled();
  expect(pinned.locked).toBe(true);
  expect(pinned.edit).toHaveBeenCalledWith({ text: pair.markdown });
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('locks an existing app pin even when its text already matches', async () => {
  const pinned = makeComment('t1_pin', pair.markdown);
  pinned.stickied = true;
  thread.push(pinned);
  expect((await submitPair(await select(), postId)).showToast).toMatch(/up to date/);
  expect(pinned.locked).toBe(true);
  expect(pinned.edit).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('warns the moderator and leaves a new comment unpinned when Reddit rejects the lock', async () => {
  const comment = makeComment('t1_new', pair.markdown);
  comment.lock.mockRejectedValueOnce(new Error('lock failed'));
  sdk.reddit.submitComment.mockResolvedValueOnce(comment);
  expect((await submitPair(await select(), postId)).showToast).toMatch(/could not confirm.*pinned and locked/);
  expect(comment.distinguish).not.toHaveBeenCalled();
});

it('keeps another account’s pin and the existing flair when the slot is occupied', async () => {
  const human = makeComment('t1_human', 'Moderator notice', 'human-mod');
  human.stickied = true;
  thread.push(human);
  expect((await submitPair(await select(), postId)).showToast).toMatch(/Another account/);
  expect(human.edit).not.toHaveBeenCalled();
  expect(human.lock).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('preserves a moderator pin added during submission and creates a fresh reply after it is unpinned', async () => {
  const appComment = makeComment('t1_app', pair.markdown);
  const moderatorPin = makeComment('t1_notice', 'Emergency notice', 'human-mod');
  sdk.reddit.submitComment.mockImplementationOnce(() => {
    moderatorPin.stickied = true;
    thread.push(appComment, moderatorPin);
    return appComment;
  });
  expect((await submitPair(await select(), postId)).showToast).toMatch(/Flair applied.*pinned comment changed/);
  expect(moderatorPin.stickied).toBe(true);
  expect(appComment.distinguish).not.toHaveBeenCalled();
  moderatorPin.stickied = false;
  expect((await submitPair(await select(), postId)).showToast).toMatch(/up to date/);
  expect(appComment.distinguish).not.toHaveBeenCalled();
  expect(thread.at(-1)?.stickied).toBe(true);
  expect(sdk.reddit.submitComment).toHaveBeenCalledTimes(2);
});

it('rechecks the pin after editing a previously pinned app comment', async () => {
  await submitPair(await select(), postId);
  const appComment = thread[0]!;
  const moderatorPin = makeComment('t1_notice', 'Another announcement', 'human-mod');
  appComment.edit.mockImplementationOnce(async ({ text }) => {
    appComment.body = text;
    appComment.stickied = false;
    moderatorPin.stickied = true;
    thread.push(moderatorPin);
  });
  expect((await submitPair(await select(1), postId)).showToast).toMatch(/pinned comment changed/);
  expect(appComment.distinguish).toHaveBeenCalledTimes(1);
  expect(moderatorPin.stickied).toBe(true);
});

it('uses the current pin if a moderator unpins the app comment during the flair change', async () => {
  await submitPair(await select(), postId);
  const old = thread[0]!;
  sdk.reddit.setPostFlair.mockImplementationOnce(() => { old.stickied = false; });
  expect((await submitPair(await select(1), postId)).showToast).toMatch(/up to date/);
  expect(old.edit).not.toHaveBeenCalled();
  expect(old.stickied).toBe(false);
  expect(thread[1]).toMatchObject({ body: second.markdown, stickied: true });
});

it('leaves the slot alone when another moderator pins a comment during the flair change', async () => {
  const other = makeComment('t1_other', 'Moderator update', 'human');
  thread.push(other);
  sdk.reddit.setPostFlair.mockImplementationOnce(() => { other.stickied = true; });
  expect((await submitPair(await select(), postId)).showToast).toMatch(/pinned comment changed/);
  expect(other.edit).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('stops before mutation on a failed pin lookup and allows the original form to retry', async () => {
  sdk.reddit.getComments.mockImplementationOnce(() => { throw new Error('unavailable'); });
  const data = await select();
  await expect(submitPair(data, postId)).rejects.toThrow('unavailable');
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
  expect((await submitPair(data, postId)).showToast).toMatch(/up to date/);
});

it.each([
  ['apply-lock:', /running/], ['flair-lock:', /restoring/],
] as const)('leaves a busy form usable after %s is released', async (prefix, message) => {
  const data = await select();
  vi.useFakeTimers();
  await redis.set(prefix + postId, 'other', { expiration: new Date(Date.now() + 1000) });
  expect((await submitPair(data, postId)).showToast).toMatch(message);
  vi.advanceTimersByTime(1000);
  expect((await submitPair(data, postId)).showToast).toMatch(/up to date/);
  expect((await submitPair(data, postId)).showToast).toMatch(/already submitted/);
  expect(sdk.reddit.submitComment).toHaveBeenCalledOnce();
});

it.each(['deleted', 'removed'])('replaces a %s managed comment once', async (reason) => {
  await submitPair(await select(), postId);
  if (reason === 'deleted') thread.splice(0);
  else thread[0]!.removed = true;
  await submitPair(await select(1), postId);
  await submitPair(await select(1), postId);
  expect(thread.filter(c => c.stickied && !c.removed)).toHaveLength(1);
  expect(sdk.reddit.submitComment).toHaveBeenCalledTimes(2);
});

it('retries a failed edit on the original pinned comment', async () => {
  await submitPair(await select(), postId);
  const original = thread[0]!;
  original.edit.mockRejectedValueOnce(new Error('edit failed'));
  expect((await submitPair(await select(1), postId)).showToast).toMatch(/could not confirm/);
  await submitPair(await select(1), postId);
  expect(original).toMatchObject({ body: second.markdown, stickied: true });
  expect(sdk.reddit.submitComment).toHaveBeenCalledTimes(1);
});

it('directs moderators to configuration when there are no saved pairs', async () => {
  pairs.listPairs.mockResolvedValue([]);
  expect((await choosePair(postId)).showToast).toMatch(/Add flair and comment pair/);
});

it('lets a moderator replace a deleted default flair and edit an existing pinned comment', async () => {
  pairs.listPairs.mockResolvedValue([pair]);
  sdk.reddit.getPostFlairTemplates.mockResolvedValue([{ id: 'new-flair', text: 'New flair' }]);
  const form = await choosePair(postId);
  expect(form.showForm?.form.fields).toMatchObject([
    { defaultValue: [], helpText: expect.stringMatching(/replacement/) }, { defaultValue: pair.markdown },
  ]);
  const pinned = makeComment('t1_app', 'Prior text');
  pinned.stickied = true;
  thread.push(pinned);
  sdk.reddit.getPostById.mockResolvedValue({ flair: { templateId: 'new-flair' } });
  const markdown = '    one-off code block\n';
  const result = await submitPair({ flair: [option(form, 'flair', 'New flair')], markdown }, postId);
  expect(result.showToast).toMatch(/up to date/);
  expect(pinned.edit).toHaveBeenCalledWith({ text: markdown });
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('rejects invalid review fields before claiming the form or changing the post', async () => {
  const valid = await select();
  for (const markdown of [undefined, ' \n ', '🌲'.repeat(10_001)]) {
    expect((await submitPair({ ...valid, markdown }, postId)).showToast).toBeTruthy();
  }
  expect((await submitPair({ ...valid, flair: [...valid.flair, ...valid.flair] }, postId)).showToast).toMatch(/Select one/);
  expect(redis.set).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
  expect((await submitPair(valid, postId)).showToast).toMatch(/up to date/);
});

it('rejects missing or mismatched post context and malformed selections', async () => {
  const data = await select();
  pairs.getPair.mockClear();
  expect((await submitPair(data, undefined)).showToast).toMatch(/Reopen/);
  expect((await submitPair(data, 't3_other')).showToast).toMatch(/Reopen/);
  expect((await submitPair({ flair: [] }, postId)).showToast).toMatch(/Select one/);
  const malformed = data.flair[0]!.split('|');
  malformed[3] = 'x'.repeat(36) + ':flair-1';
  expect((await submitPair({ ...data, flair: [malformed.join('|')] }, postId)).showToast).toMatch(/Reopen/);
  expect(pairs.getPair).not.toHaveBeenCalled();
});

it('rejects stale pairs and deleted flair templates before claiming the form', async () => {
  const data = await select();
  pairs.getPair.mockResolvedValueOnce({ ...pair, revision: 'v2' }).mockResolvedValueOnce(undefined);
  expect((await submitPair(data, postId)).showToast).toMatch(/changed or deleted/);
  expect((await submitPair(data, postId)).showToast).toMatch(/changed or deleted/);
  sdk.reddit.getPostFlairTemplates.mockResolvedValue([]);
  expect((await submitPair(data, postId)).showToast).toMatch(/no longer available/);
  expect(redis.set).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
});

it('stops before touching Reddit if the form claim fails', async () => {
  const set = redis.set.getMockImplementation()!;
  redis.set.mockImplementation((key, value, options) => {
    if (key.startsWith('apply:')) throw new Error('unavailable');
    return set(key, value, options);
  });
  await expect(submitPair(await select(), postId)).rejects.toThrow('unavailable');
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('withholds the comment when the flair write fails or cannot be verified', async () => {
  sdk.reddit.setPostFlair.mockRejectedValueOnce(new Error('unavailable'));
  expect((await submitPair(await select(), postId)).showToast).toMatch(/No comment was sent/);
  sdk.reddit.getPostById.mockResolvedValueOnce({ flair: { templateId: 'old-flair' } });
  expect((await submitPair(await select(), postId)).showToast).toMatch(/No comment was sent/);
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
  expect(await redis.get('protected-flair:' + postId)).toBeUndefined();
});

it('reports a storage failure after applying flair without posting the comment', async () => {
  const set = redis.set.getMockImplementation()!;
  redis.set.mockImplementation((key, value, options) => {
    if (key.startsWith('protected-flair:')) throw new Error('storage unavailable');
    return set(key, value, options);
  });
  expect((await submitPair(await select(), postId)).showToast).toMatch(/protection could not be saved/);
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('leaves an unpinned reply from a timed-out submission for manual cleanup', async () => {
  const data = await select();
  const accepted = makeComment('t1_delayed', pair.markdown);
  sdk.reddit.submitComment.mockImplementationOnce(() => {
    thread.push(accepted);
    throw new Error('timeout');
  });
  expect((await submitPair(data, postId)).showToast).toMatch(/Check the post before retrying/);
  expect((await submitPair(data, postId)).showToast).toMatch(/already submitted/);
  expect((await submitPair(await select(1), postId)).showToast).toMatch(/up to date/);
  expect(accepted).toMatchObject({ body: pair.markdown, stickied: false });
  expect(accepted.edit).not.toHaveBeenCalled();
  expect(accepted.distinguish).not.toHaveBeenCalled();
  expect(thread[1]).toMatchObject({ body: second.markdown, stickied: true });
});

it('allows an immediate corrected submission after Reddit explicitly rejects the first comment', async () => {
  sdk.reddit.submitComment.mockRejectedValueOnce(new Error('failed to reply to comment'));
  expect((await submitPair(await select(), postId)).showToast).toMatch(/Reddit rejected/);
  expect((await submitPair(await select(1), postId)).showToast).toMatch(/up to date/);
  expect(thread).toHaveLength(1);
  expect(thread[0]).toMatchObject({ body: second.markdown, stickied: true });
});
