import { beforeEach, expect, it, vi } from 'vitest';
import { choosePair, submitPair } from '../src/apply';

const sdk = vi.hoisted(() => ({
  context: { subredditName: 'example' },
  reddit: {
    getPostFlairTemplates: vi.fn(), setPostFlair: vi.fn(), getPostById: vi.fn(), submitComment: vi.fn(),
  },
  redis: { set: vi.fn() },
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
  const claims = new Set<string>();
  sdk.redis.set.mockImplementation((key: string) => {
    if (claims.has(key)) return '';
    claims.add(key);
    return 'OK';
  });
});

it('shows the available pairs and applies exactly the selected one as the app', async () => {
  const options = await picker();
  expect(options.map(({ label }) => label)).toEqual(['Update', 'Transit']);
  const data = { pair: [options[1]!.value] };
  expect((await submitPair(data, postId)).showToast).toMatch(/bot comment posted/);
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

it('accepts deliberate A, B, A submissions on the same post', async () => {
  for (const index of [0, 1, 0]) {
    expect((await submitPair(await select(index), postId)).showToast).toMatch(/bot comment posted/);
  }
  expect(sdk.reddit.submitComment.mock.calls.map(([request]) => request.text))
    .toEqual([pair.markdown, second.markdown, pair.markdown]);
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

it('reports an unconfirmed comment and allows a fresh attempt after inspection', async () => {
  const data = await select();
  sdk.reddit.submitComment.mockRejectedValueOnce(new Error('timeout'));
  expect((await submitPair(data, postId)).showToast).toMatch(/Flair applied.*did not confirm the comment/);
  expect((await submitPair(data, postId)).showToast).toMatch(/already submitted/);
  expect((await submitPair(await select(), postId)).showToast).toMatch(/bot comment posted/);
  expect(sdk.reddit.submitComment).toHaveBeenCalledTimes(2);
});
