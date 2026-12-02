"use client"

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';

type SlackSettings = {
  signInEmail: string | null;
  slackEmail: string | null;
  slackConfigured: boolean;
  matched: boolean | null;
};

/** Account page: the email Deep Work reminders use to find the student in Slack. */
export default function DeepWorkSlackEmail() {
  const [settings, setSettings] = useState<SlackSettings | null>(null);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    fetch('/api/deep-work/slack')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: SlackSettings | null) => {
        if (!data) return;
        setSettings(data);
        setValue(data.slackEmail ?? '');
      })
      .catch(() => {});
  }, []);

  async function save(next: string) {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch('/api/deep-work/slack', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slackEmail: next }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not save.');
      setSettings(data);
      setValue(data.slackEmail ?? '');
      setMessage(
        data.matched === true
          ? { ok: true, text: 'Saved. We found you in Slack.' }
          : data.matched === false
            ? { ok: false, text: "Saved, but nobody in our Slack workspace has that email. Check the email on your Slack profile." }
            : { ok: true, text: 'Saved.' }
      );
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'Could not save.' });
    } finally {
      setSaving(false);
    }
  }

  if (!settings) return null;
  const unchanged = value.trim().toLowerCase() === (settings.slackEmail ?? '');

  return (
    <div className="mt-6 pt-5 border-t border-gray-200">
      <h3 className="text-base font-semibold text-gray-900">Slack reminders</h3>
      <p className="text-sm text-gray-500 mt-1">
        We send Deep Work reminders as Slack messages, finding you by your email
        {settings.signInEmail ? (
          <>
            {' '}(<span className="font-medium text-gray-700">{settings.slackEmail || settings.signInEmail}</span>)
          </>
        ) : null}
        . If your Slack account uses a different email, enter it here.
      </p>
      <div className="flex flex-wrap items-center gap-2 mt-3">
        <input
          type="email"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setMessage(null);
          }}
          placeholder={settings.signInEmail ?? 'you@example.com'}
          className="flex-1 min-w-[220px] rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-electric-blue focus:ring-electric-blue"
        />
        <button
          type="button"
          onClick={() => save(value)}
          disabled={saving || unchanged}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold bg-electric-blue text-white hover:opacity-90 disabled:opacity-50"
        >
          {saving && <Loader2 className="w-4 h-4 animate-spin" />}
          Save
        </button>
        {settings.slackEmail && (
          <button
            type="button"
            onClick={() => save('')}
            disabled={saving}
            className="px-3 py-2 text-sm font-semibold text-gray-600 hover:text-gray-900"
          >
            Use my sign-in email
          </button>
        )}
      </div>
      {message && <p className={`text-sm mt-2 ${message.ok ? 'text-green-700' : 'text-amber-700'}`}>{message.text}</p>}
    </div>
  );
}
