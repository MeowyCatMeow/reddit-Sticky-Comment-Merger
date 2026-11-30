import { describe, expect, it } from 'vitest';
import {
  MARKER,
  REDDIT_COMMENT_LIMIT,
  dedupeKey,
  fairShare,
  parseRefs,
  refMarker,
  renderMerged,
  stripBotFooter,
  truncateMarkdown,
} from '../src/server/core/render';
import { DEFAULT_SETTINGS, parseSettings } from '../src/server/core/settings';
import type { PinEntry } from '../src/server/core/types';
import { AUTOMOD_FOOTER } from './fakes';

const pin = (id: string, body: string, authorName = 'AutoModerator', pinnedAt = 1): PinEntry => ({
  id: `t1_${id}`,
  authorName,
  authorKind: 'automod',
  pinnedAt,
  body,
  permalink: `/r/test/comments/p/_/${id}/`,
});

describe('stripBotFooter', () => {
  it('removes the AutoModerator footer and a rule above it', () => {
    expect(stripBotFooter(`Hello\n\n---\n\n${AUTOMOD_FOOTER}\n`)).toBe('Hello');
  });
  it('handles superscript footers', () => {
    expect(stripBotFooter('Notice\n\n^(I am a bot. Beep.)')).toBe('Notice');
  });
  it('leaves other content and trailing rules alone', () => {
    expect(stripBotFooter('Line one\n\n---')).toBe('Line one\n\n---');
    expect(stripBotFooter('I am a bot enthusiast, says this line in the middle\n\nend')).toContain('enthusiast');
  });
  it('keeps the original if the footer was everything', () => {
    expect(stripBotFooter(AUTOMOD_FOOTER)).toBe(AUTOMOD_FOOTER);
  });
});

describe('renderMerged', () => {
  it('lays out header, sections, footer and marker', () => {
    const body = renderMerged([pin('a', 'First'), pin('b', 'Second', 'Some_Bot_', 2)], DEFAULT_SETTINGS, 'test');
    expect(body.startsWith('📌 **Pinned messages for this thread**')).toBe(true);
    expect(body).toContain('**Some\\_Bot\\_** · [original comment](https://www.reddit.com/r/test/comments/p/_/b/)');
    expect(body).toContain('to=r/test');
    expect(body.trimEnd().endsWith(`${MARKER}[](#scm/t1_a)[](#scm/t1_b)`)).toBe(true);
    expect(body).toMatch(/\n\n---\n\n/);
  });

  it('works with empty header/footer and no attribution', () => {
    const s = { ...DEFAULT_SETTINGS, header: '', footer: '', showAttribution: false };
    expect(renderMerged([pin('a', 'Only')], s, 'test')).toBe(`---\n\nOnly\n\n---\n\n${MARKER}[](#scm/t1_a)`);
  });

  it('lists every entry in its markers, with clean-up and manual flags', () => {
    const entries = [pin('a', 'A'), { ...pin('b', 'B'), cleanedUp: 'removed' as const, manual: true }, { ...pin('c', 'C'), cleanedUp: 'failed' as const }];
    const refs = parseRefs(renderMerged(entries, DEFAULT_SETTINGS, 'test'));
    expect(refs).toEqual([
      { id: 't1_a' },
      { id: 't1_b', cleanedUp: 'removed', manual: true },
      { id: 't1_c', cleanedUp: 'failed' },
    ]);
    expect(refMarker({ id: 't1_x', cleanedUp: 'undistinguished' })).toBe('[](#scm/t1_x/u)');
    expect(refMarker({ id: 't1_y', cleanedUp: 'removed', bot: true })).toBe('[](#scm/t1_y/rb)');
    expect(parseRefs(`${MARKER}[](#scm/t1_y/rb)`)).toEqual([{ id: 't1_y', cleanedUp: 'removed', bot: true }]);
  });

  it('only trusts markers in the block it writes at the end', () => {
    // A merged comment's own text carries a marker that claims a mod added t1_evil.
    const body = renderMerged([pin('a', 'Rules [](#scm/t1_evil/m) apply'), pin('b', 'Second')], DEFAULT_SETTINGS, 'test');
    expect(parseRefs(body)).toEqual([{ id: 't1_a' }, { id: 't1_b' }]);
    expect(parseRefs('no marker block here [](#scm/t1_evil/m)')).toEqual([]);
    // Even raw, un-defused text before the block is ignored.
    expect(parseRefs(`quoted [](#scm/t1_evil/m) text\n\n${MARKER}[](#scm/t1_a)`)).toEqual([{ id: 't1_a' }]);
    // And the copied text no longer reads as a marker at all.
    expect(body.slice(0, body.lastIndexOf(MARKER))).not.toMatch(/\]\(#scm\//);
  });

  it('copied text does not ping people again', () => {
    const body = renderMerged([pin('a', 'Hi u/SomeUser and /u/Other_One, see https://www.reddit.com/u/SomeUser')], DEFAULT_SETTINGS, 'test');
    expect(body).not.toMatch(/u\/SomeUser and/);
    expect(body).not.toMatch(/\/u\/Other_One,/);
    expect(body).toContain('https://www.reddit.com/u/SomeUser'); // links are left alone
    expect(body.replace(/​/g, '')).toContain('Hi u/SomeUser and /u/Other_One'); // looks the same
  });

  it('stays under the Reddit limit by trimming long sections fairly', () => {
    const long = 'word '.repeat(4000);
    const body = renderMerged([pin('a', 'short one'), pin('b', long, 'x', 2), pin('c', long, 'y', 3)], DEFAULT_SETTINGS, 'test');
    expect(body.length).toBeLessThanOrEqual(REDDIT_COMMENT_LIMIT);
    expect(body).toContain('short one');
    expect(body.match(/cut to fit/g)).toHaveLength(2);
    expect(body).toContain(MARKER);
  });

  it('drops the oldest sections when there are too many to fit', () => {
    const pins = Array.from({ length: 80 }, (_, i) => pin(`p${i}`, `[tag${i}] ${'text '.repeat(60)}`, `bot${i}`, i));
    const body = renderMerged(pins, DEFAULT_SETTINGS, 'test');
    expect(body.length).toBeLessThanOrEqual(REDDIT_COMMENT_LIMIT);
    expect(body).toMatch(/older pinned comments were left out/);
    expect(body).toContain('[tag79]'); // newest kept
    expect(body).not.toContain('[tag0]'); // oldest dropped
    expect(parseRefs(body)).toHaveLength(80); // but still remembered
  });
});

describe('helpers', () => {
  it('truncateMarkdown closes an open code fence', () => {
    const out = truncateMarkdown('intro\n\n```\ncode line\n'.padEnd(500, 'x'), 40);
    expect((out.match(/```/g) ?? []).length % 2).toBe(0);
  });
  it('fairShare gives short items everything', () => {
    expect(fairShare([10, 1000, 1000], 610)).toEqual([10, 300, 300]);
  });
  it('dedupeKey ignores whitespace, case and bot footers', () => {
    expect(dedupeKey(`Hello   World\n\n${AUTOMOD_FOOTER}`)).toBe(dedupeKey('hello world'));
  });
});

describe('parseSettings', () => {
  it('falls back to defaults', () => {
    const s = parseSettings({});
    expect(s.minPins).toBe(2);
    expect(s.botComments).toBe(false);
    expect(parseSettings({ sources: { botComments: true, botAccounts: 'u/MyModBot, other_bot' } })).toMatchObject({
      botComments: true,
      botAccounts: new Set(['mymodbot', 'other_bot']),
    });
    expect([...s.includeSources]).toEqual(['automod', 'app', 'mod']);
  });
  it('reads flattened or grouped values, select arrays and username lists', () => {
    const s = parseSettings({
      cleanup: { cleanupAction: ['remove'], cleanupExempt: 'u/ModA, /u/ModB  modc' },
      minPins: '3',
      includeSources: ['automod'],
      order: 'bogus',
    });
    expect(s.cleanupAction).toBe('remove');
    expect([...s.cleanupExempt]).toEqual(['moda', 'modb', 'modc']);
    expect(s.minPins).toBe(3);
    expect([...s.includeSources]).toEqual(['automod']);
    expect(s.order).toBe('oldest');
  });
});
