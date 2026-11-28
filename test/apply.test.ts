import { beforeEach, expect, it, vi } from 'vitest';
import { choosePair, submitPair } from '../src/apply';

const sdk = vi.hoisted(() => ({
  context: { subredditName: 'example', appSlug: 'example-app' },
  reddit: {
    getPostFlairTemplates: vi.fn(), setPostFlair: vi.fn(), getPostById: vi.fn(),
    getComments: vi.fn(), getCommentById: vi.fn(), submitComment: vi.fn(),
  },
  redis: { set: vi.fn(), get: vi.fn(), watch: vi.fn() },
}));
const config = vi.hoisted(() => ({ listPairs: vi.fn(), getPair: vi.fn() }));
vi.mock('@devvit/web/server', () => sdk);
vi.mock('../src/config', () => config);

const postId = 't3_abc';
const pair = {
  id: 'first', revision: 'v1', label: 'Update',
  flairTemplateId: 'flair-1', markdown: '  **Update**\n\n[Details](/r/example)\n',
};
const second = { ...pair, id: 'second', label: 'Transit', markdown: '**Transit update**' };

function makeComment(id: string, body: string, authorName = 'example-app') {
  return {
    postId, parentId: postId, id, body, authorName, stickied: false, removed: false, spam: false,
    edit: vi.fn(async function (this: { body: string }, options: { text: string }) { this.body = options.text; }),
    distinguish: vi.fn(async function (this: { stickied: boolean }, sticky: boolean) { this.stickied = sticky; }),
  };
}
const thread: ReturnType<typeof makeComment>[] = [];
const store = new Map<string, string>();

async function picker() {
  const { showForm } = await choosePair(postId);
  expect(showForm?.name).toBe('applyPair');
  const field = showForm?.form.fields[0];
  if (field?.type !== 'select') throw new Error('Expected pair selector');
  return field.options;
}

async function select(index = 0) {
  return { pair: [(await picker())[index]!.value] };
}

beforeEach(() => {
  vi.resetAllMocks();
  config.listPairs.mockResolvedValue([pair, second]);
  config.getPair.mockImplementation((id: string) => [pair, second].find(item => item.id === id));
  sdk.reddit.getPostFlairTemplates.mockResolvedValue([{ id: 'flair-1' }]);
  sdk.reddit.getPostById.mockResolvedValue({ flair: { templateId: pair.flairTemplateId } });
  thread.length = 0;
  store.clear();
  sdk.reddit.getComments.mockImplementation(() => thread);
  sdk.reddit.getCommentById.mockImplementation(async (id: string) => {
    const comment = thread.find(c => c.id === id);
    if (!comment) throw new Error('not found');
    return comment;
  });
  sdk.reddit.submitComment.mockImplementation(async ({ text }: { text: string }) => {
    const comment = makeComment('t1_' + thread.length, text);
    thread.push(comment);
    return comment;
  });
  sdk.redis.get.mockImplementation((key: string) => store.get(key));
  sdk.redis.set.mockImplementation((key: string, value: string, options?: { nx?: boolean }) => {
    if (options?.nx && store.has(key)) return '';
    store.set(key, value);
    return 'OK';
  });
  sdk.redis.watch.mockImplementation(() => {
    let toDelete: string;
    return { multi: vi.fn(), unwatch: vi.fn(), del: (key: string) => { toDelete = key; }, exec: () => [store.delete(toDelete)] };
  });
});

it('shows the available pairs and applies exactly the selected one as the app', async () => {
  const options = await picker();
  expect(options.map(({ label }) => label)).toEqual(['Update', 'Transit']);
  const data = { pair: [options[1]!.value] };
  expect((await submitPair(data, postId)).showToast).toMatch(/pinned app comment is up to date/);
  expect(thread[0]?.distinguish).toHaveBeenCalledWith(true);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledWith({
    subredditName: 'example', postId, flairTemplateId: second.flairTemplateId,
  });
  expect(sdk.reddit.submitComment).toHaveBeenCalledWith({ id: postId, text: second.markdown, runAs: 'APP' });
  expect(sdk.reddit.setPostFlair.mock.invocationCallOrder[0])
    .toBeLessThan(sdk.reddit.submitComment.mock.invocationCallOrder[0]!);
});

it('suppresses concurrent submissions and replays from the same picker', async () => {
  const options = await picker();
  const data = { pair: [options[0]!.value] };
  await Promise.all([submitPair(data, postId), submitPair(data, postId)]);
  const changedSelection = { pair: [options[1]!.value] };
  expect((await submitPair(changedSelection, postId)).showToast).toMatch(/already submitted/);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledTimes(1);
  expect(sdk.reddit.submitComment).toHaveBeenCalledTimes(1);
  const [key, value, opts] = sdk.redis.set.mock.calls[0]!;
  expect(key).toMatch(/^apply:t3_abc:/);
  expect(value).toBe('1');
  expect(opts.nx).toBe(true);
  expect(opts.expiration.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
});

it('keeps one pinned comment through A, B, A and an identical reapplication', async () => {
  for (const index of [0, 1, 0, 0]) await submitPair(await select(index), postId);
  expect(thread).toHaveLength(1);
  expect(thread[0]).toMatchObject({ body: pair.markdown, stickied: true });
  expect(thread[0]!.edit.mock.calls.map(([request]) => request.text)).toEqual([second.markdown, pair.markdown]);
  expect(thread[0]!.distinguish).toHaveBeenCalledTimes(1);
  expect(sdk.reddit.getComments).toHaveBeenCalledTimes(1);
});

it('serializes separate pickers before either flair and comment can race', async () => {
  const [first, other] = await Promise.all([select(), select(1)]);
  const results = await Promise.all([submitPair(first, postId), submitPair(other, postId)]);
  expect(results.map(r => r.showToast)).toContainEqual(expect.stringMatching(/action is running/));
  expect(thread).toHaveLength(1);
  expect(sdk.reddit.setPostFlair).toHaveBeenCalledTimes(1);
});

it('aborts if another action took over during discovery and leaves its lock intact', async () => {
  sdk.reddit.getComments.mockImplementationOnce(() => {
    store.set('apply-lock:' + postId, 'new-holder');
    return [];
  });
  expect((await submitPair(await select(), postId)).showToast).toMatch(/expired/);
  expect(store.get('apply-lock:' + postId)).toBe('new-holder');
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('adopts an old app comment by author and parent, even when its text has changed', async () => {
  const human = makeComment('t1_human', pair.markdown, 'human-mod');
  const nested = { ...makeComment('t1_nested', second.markdown), parentId: 't1_human' };
  const old = makeComment('t1_old', 'old Markdown', 'Example-App');
  thread.push(human, nested, old);
  await submitPair(await select(), postId);
  expect(old).toMatchObject({ body: pair.markdown, stickied: true });
  expect(old.edit).toHaveBeenCalledOnce();
  expect(human.edit).not.toHaveBeenCalled();
  expect(nested.edit).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('prefers an existing app pin over another unpinned legacy reply', async () => {
  const old = makeComment('t1_old', 'old'), pinned = makeComment('t1_pin', 'pinned');
  pinned.stickied = true;
  thread.push(old, pinned);
  await submitPair(await select(), postId);
  expect(old.edit).not.toHaveBeenCalled();
  expect(pinned.edit).toHaveBeenCalledWith({ text: pair.markdown });
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('keeps another account’s pin and the existing flair when the slot is occupied', async () => {
  const human = makeComment('t1_human', 'Moderator notice', 'human-mod');
  human.stickied = true;
  thread.push(human);
  expect((await submitPair(await select(), postId)).showToast).toMatch(/Another account/);
  expect(human.edit).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
});

it('pins the same comment again after it is unpinned or a pin attempt fails', async () => {
  const old = makeComment('t1_old', pair.markdown);
  thread.push(old);
  old.distinguish.mockRejectedValueOnce(new Error('pin failed'));
  expect((await submitPair(await select(), postId)).showToast).toMatch(/could not confirm/);
  expect((await submitPair(await select(), postId)).showToast).toMatch(/up to date/);
  old.stickied = false;
  await submitPair(await select(), postId);
  expect(old.distinguish).toHaveBeenCalledTimes(3);
  expect(sdk.reddit.submitComment).not.toHaveBeenCalled();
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

it('does not post a replacement when a known comment lookup fails transiently', async () => {
  await submitPair(await select(), postId);
  sdk.reddit.getCommentById.mockRejectedValueOnce(new Error('unavailable'));
  await expect(submitPair(await select(1), postId)).rejects.toThrow('unavailable');
  expect(sdk.reddit.submitComment).toHaveBeenCalledTimes(1);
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
  config.listPairs.mockResolvedValue([]);
  expect((await choosePair(postId)).showToast).toMatch(/Save a flair/);
});

it('rejects missing or mismatched post context and malformed selections', async () => {
  const data = await select();
  expect((await submitPair(data, undefined)).showToast).toMatch(/Reopen/);
  expect((await submitPair(data, 't3_other')).showToast).toMatch(/Reopen/);
  expect((await submitPair({ pair: [] }, postId)).showToast).toMatch(/Choose one/);
  expect(config.getPair).not.toHaveBeenCalled();
});

it('rejects stale pairs and deleted flair templates before claiming the form', async () => {
  const data = await select();
  config.getPair.mockResolvedValueOnce({ ...pair, revision: 'v2' }).mockResolvedValueOnce(undefined);
  expect((await submitPair(data, postId)).showToast).toMatch(/changed or deleted/);
  expect((await submitPair(data, postId)).showToast).toMatch(/changed or deleted/);
  sdk.reddit.getPostFlairTemplates.mockResolvedValue([]);
  expect((await submitPair(data, postId)).showToast).toMatch(/template is gone/);
  expect(sdk.redis.set).not.toHaveBeenCalled();
  expect(sdk.reddit.setPostFlair).not.toHaveBeenCalled();
});

it('stops before touching Reddit if the form claim fails', async () => {
  sdk.redis.set.mockRejectedValueOnce(new Error('unavailable'));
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
});

it('recovers a timed-out submission from Reddit while suppressing a second create', async () => {
  const data = await select();
  sdk.reddit.submitComment.mockRejectedValueOnce(new Error('timeout'));
  expect((await submitPair(data, postId)).showToast).toMatch(/Flair applied.*could not confirm/);
  expect((await submitPair(data, postId)).showToast).toMatch(/already submitted/);
  expect((await submitPair(await select(), postId)).showToast).toMatch(/unconfirmed/);
  thread.push(makeComment('t1_delayed', pair.markdown));
  expect((await submitPair(await select(1), postId)).showToast).toMatch(/up to date/);
  expect(thread[0]).toMatchObject({ body: second.markdown, stickied: true });
  expect(sdk.reddit.submitComment).toHaveBeenCalledTimes(1);
});
