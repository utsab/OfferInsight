import {
  entriesHash,
  fetchNotesText,
  NotesFetchError,
  newestEntries,
  parseEntryDate,
  parseGoogleDocId,
  splitNotesEntries,
} from '../lib/deep-work/mentoring-notes';

const NOW = new Date('2026-11-30T22:00:00Z');
const DOC = 'https://docs.google.com/document/d/1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI/edit?tab=t.0';

// Shaped like a real notes doc: newest first, some dates without a year, bullets, a mentor TODO.
const NOTES = `﻿Nov 17\r
\r
Investigating a new open source project\r
Watch this video to help you find a new issue to work on.\r
\r
Nov 5, 2026\r
\r
  - Feedback: Attend the hack sessions more consistently\r
  - Try again to complete the self-reflection activities\r
\r
Oct 8, 2026\r
\r
  - TODO: mentor will mail a book to the student's home address\r
  - Practice #1: solve one issue in an open source project\r
\r
June 4, 2026\r
\r
  - Decision: contribute to an established project\r
`;

describe('parseGoogleDocId', () => {
  it('reads the id from Google Docs links', () => {
    expect(parseGoogleDocId(DOC)).toBe('1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI');
    expect(parseGoogleDocId('https://docs.google.com/document/u/0/d/1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI')).toBe(
      '1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI'
    );
  });

  it('rejects anything else', () => {
    expect(parseGoogleDocId('https://docs.google.com/spreadsheets/d/1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI')).toBeNull();
    expect(parseGoogleDocId('https://evil.example.com/document/d/1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI')).toBeNull();
    expect(parseGoogleDocId('http://docs.google.com/document/d/1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI')).toBeNull();
    expect(parseGoogleDocId('not a url')).toBeNull();
  });
});

describe('parseEntryDate', () => {
  it.each([
    ['Nov 5, 2026', '2026-11-05'],
    ['June 4, 2026', '2026-06-04'],
    ['November 17th', '2026-11-17'],
    ['Sept 3 2026', '2026-09-03'],
    ['11/17/2026', '2026-11-17'],
    ['**Nov 17**', '2026-11-17'],
  ])('reads %s', (line, iso) => {
    expect(parseEntryDate(line, NOW)?.toISOString().slice(0, 10)).toBe(iso);
  });

  it('puts a year-less date in the past', () => {
    expect(parseEntryDate('Dec 15', NOW)?.toISOString().slice(0, 10)).toBe('2025-12-15');
    expect(parseEntryDate('Nov 17', NOW)?.toISOString().slice(0, 10)).toBe('2026-11-17');
  });

  it('ignores lines that are not just a date', () => {
    expect(parseEntryDate('Nov 5 we talked about resumes', NOW)).toBeNull();
    expect(parseEntryDate('Mayday 3', NOW)).toBeNull();
    expect(parseEntryDate('Feb 30, 2026', NOW)).toBeNull();
    expect(parseEntryDate('- Practice #1', NOW)).toBeNull();
  });
});

describe('splitNotesEntries / newestEntries', () => {
  it('splits at date lines, newest first', () => {
    const entries = splitNotesEntries(NOTES, NOW);
    expect(entries.map((e) => e.heading)).toEqual(['Nov 17', 'Nov 5, 2026', 'Oct 8, 2026', 'June 4, 2026']);
    expect(entries[0].body).toContain('Watch this video');
    expect(entries[0].body).not.toContain('Nov 5');
  });

  it('keeps only the two newest entries, so older details never leave the module', () => {
    const entries = newestEntries(NOTES, NOW);
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.body).join('\n')).not.toContain('home address');
  });

  it('sorts by date even when the doc is out of order', () => {
    const entries = newestEntries('Oct 1, 2026\nold\n\nNov 20, 2026\nnew\n\nNov 2, 2026\nmiddle', NOW);
    expect(entries.map((e) => e.body)).toEqual(['new', 'middle']);
  });

  it('skips empty entries and returns nothing without dates', () => {
    expect(newestEntries('Nov 20, 2026\n\nNov 2, 2026\nreal\n\nOct 1, 2026\nolder', NOW).map((e) => e.body)).toEqual([
      'real',
      'older',
    ]);
    expect(newestEntries('just some text', NOW)).toEqual([]);
  });

  it('hashes only the used entries', () => {
    const a = entriesHash(newestEntries(NOTES, NOW));
    const editedOld = NOTES.replace('established project', 'any project');
    const editedNew = NOTES.replace('Watch this video', 'Watch that video');
    expect(entriesHash(newestEntries(editedOld, NOW))).toBe(a);
    expect(entriesHash(newestEntries(editedNew, NOW))).not.toBe(a);
  });
});

describe('fetchNotesText', () => {
  const response = (body: string, type: string, status = 200) =>
    new Response(body, { status, headers: { 'content-type': type } });

  it('downloads the plain-text export', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response('Nov 17\nhi', 'text/plain; charset=utf-8'));
    await expect(fetchNotesText(DOC, fetchImpl)).resolves.toBe('Nov 17\nhi');
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'https://docs.google.com/document/d/1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI/export?format=txt'
    );
  });

  it('explains how to share a doc that is not link-viewable', async () => {
    const signIn = jest.fn().mockResolvedValue(response('<html>Sign in</html>', 'text/html'));
    await expect(fetchNotesText(DOC, signIn)).rejects.toThrow(/Anyone with the link/);
    const forbidden = jest.fn().mockResolvedValue(response('', 'text/plain', 403));
    await expect(fetchNotesText(DOC, forbidden)).rejects.toBeInstanceOf(NotesFetchError);
  });

  it('rejects non-Docs links and network failures', async () => {
    await expect(fetchNotesText('https://example.com', jest.fn())).rejects.toThrow(/not a Google Docs link/);
    await expect(fetchNotesText(DOC, jest.fn().mockRejectedValue(new Error('offline')))).rejects.toThrow(/Couldn't reach/);
  });
});
