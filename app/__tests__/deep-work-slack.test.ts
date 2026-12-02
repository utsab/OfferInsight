import { SlackApiError, SlackClient, slackConfigured } from '../lib/deep-work/slack';

function fakeFetch(responses: Record<string, unknown>) {
  return jest.fn(async (url: string, init: RequestInit) => {
    const method = url.split('/api/')[1];
    return { status: 200, json: async () => responses[method] ?? { ok: false, error: 'unexpected' }, init } as unknown as Response;
  });
}

describe('SlackClient', () => {
  it('finds a member by email, and returns null when they are not in the workspace', async () => {
    const found = new SlackClient('xoxb', fakeFetch({ 'users.lookupByEmail': { ok: true, user: { id: 'U1' } } }) as never);
    expect(await found.lookupUserIdByEmail('a@b.c')).toBe('U1');
    const missing = new SlackClient('xoxb', fakeFetch({ 'users.lookupByEmail': { ok: false, error: 'users_not_found' } }) as never);
    expect(await missing.lookupUserIdByEmail('a@b.c')).toBeNull();
  });

  it('throws Slack errors with their code', async () => {
    const client = new SlackClient('xoxb', fakeFetch({ 'chat.postMessage': { ok: false, error: 'not_in_channel' } }) as never);
    await expect(client.postMessage('D1', 'hi')).rejects.toEqual(new SlackApiError('chat.postMessage', 'not_in_channel'));
  });

  it('schedules with a unix post_at and returns the scheduled id', async () => {
    const fetchImpl = fakeFetch({ 'chat.scheduleMessage': { ok: true, scheduled_message_id: 'Q1' } });
    const client = new SlackClient('xoxb-token', fetchImpl as never);
    expect(await client.scheduleMessage('D1', 'hello', new Date('2026-11-27T03:30:00Z'))).toBe('Q1');
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const body = new URLSearchParams(init.body as URLSearchParams);
    expect(body.get('post_at')).toBe(String(Date.parse('2026-11-27T03:30:00Z') / 1000));
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer xoxb-token');
  });

  it('treats deleting an already-sent message as done', async () => {
    const client = new SlackClient('xoxb', fakeFetch({ 'chat.deleteScheduledMessage': { ok: false, error: 'invalid_scheduled_message_id' } }) as never);
    await expect(client.deleteScheduledMessage('D1', 'Q1')).resolves.toBeUndefined();
  });

  it('is off without a token', () => {
    expect(slackConfigured({} as NodeJS.ProcessEnv)).toBe(false);
    expect(slackConfigured({ SLACK_BOT_TOKEN: 'xoxb-1' } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });
});
