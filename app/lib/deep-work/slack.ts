/**
 * A thin Slack Web API client for Deep Work DMs. The bot token needs the scopes
 * chat:write, im:write, users:read and users:read.email. Without SLACK_BOT_TOKEN every
 * call is skipped, so local development works with Slack turned off.
 */

export class SlackApiError extends Error {
  constructor(
    public method: string,
    public code: string
  ) {
    super(`Slack ${method} failed: ${code}`);
  }
}

type Fetch = typeof fetch;

export function slackToken(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.SLACK_BOT_TOKEN?.trim() || null;
}

export function slackConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return slackToken(env) !== null;
}

export class SlackClient {
  constructor(
    private token: string,
    private fetchImpl: Fetch = fetch
  ) {}

  private async call<T>(method: string, params: Record<string, string | number>): Promise<T> {
    const body = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    const res = await this.fetchImpl(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    const data = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as {
      ok: boolean;
      error?: string;
    } & T;
    if (!data.ok) throw new SlackApiError(method, data.error ?? 'unknown_error');
    return data;
  }

  /** The member id for an email address, or null when nobody in the workspace has it. */
  async lookupUserIdByEmail(email: string): Promise<string | null> {
    try {
      const data = await this.call<{ user: { id: string } }>('users.lookupByEmail', { email });
      return data.user.id;
    } catch (error) {
      if (error instanceof SlackApiError && error.code === 'users_not_found') return null;
      throw error;
    }
  }

  /** The DM channel between the bot and this member. */
  async openDm(userId: string): Promise<string> {
    const data = await this.call<{ channel: { id: string } }>('conversations.open', { users: userId });
    return data.channel.id;
  }

  async postMessage(channel: string, text: string): Promise<void> {
    await this.call('chat.postMessage', { channel, text, unfurl_links: 'false' });
  }

  /** Queue a message for later; returns the id needed to delete it. */
  async scheduleMessage(channel: string, text: string, postAt: Date): Promise<string> {
    const data = await this.call<{ scheduled_message_id: string }>('chat.scheduleMessage', {
      channel,
      text,
      post_at: Math.floor(postAt.getTime() / 1000),
      unfurl_links: 'false',
    });
    return data.scheduled_message_id;
  }

  /** Cancel a queued message. Already sent or already deleted counts as done. */
  async deleteScheduledMessage(channel: string, scheduledMessageId: string): Promise<void> {
    try {
      await this.call('chat.deleteScheduledMessage', { channel, scheduled_message_id: scheduledMessageId });
    } catch (error) {
      if (error instanceof SlackApiError && error.code === 'invalid_scheduled_message_id') return;
      throw error;
    }
  }
}

export function slackClient(env: NodeJS.ProcessEnv = process.env): SlackClient | null {
  const token = slackToken(env);
  return token ? new SlackClient(token) : null;
}
