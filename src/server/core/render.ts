import type { CleanupResult, MergedRef, MergerSettings, PinEntry } from './types';

/**
 * Invisible marker in every combined comment. An empty link renders as nothing
 * on old and new Reddit. It identifies a comment as a merge, so the app never
 * merges a merge (its own or another install's).
 */
export const MARKER = '[](#sticky-comment-merger)';
const MARKER_RE = /\[\]\(#sticky-comment-merger\)/;

/**
 * One invisible marker per merged comment, e.g. `[](#scm/t1_abc/r)`. This is
 * the app's memory: the next merge reads it back, so pins stay in the combined
 * comment after their mod-log entries age out. Flags: r = removed by this app,
 * u = un-distinguished by this app, f = clean-up failed, m = added by a mod,
 * b = an unpinned bot comment (kept only while that option is on).
 */
const REF_RE = /\[\]\(#scm\/(t1_[a-z0-9]+)(?:\/([rufmb]+))?\)/gi;
const CLEANUP_FLAG: Record<CleanupResult, string> = { removed: 'r', undistinguished: 'u', failed: 'f' };

export function refMarker(ref: MergedRef): string {
  const flags = `${ref.cleanedUp ? CLEANUP_FLAG[ref.cleanedUp] : ''}${ref.manual ? 'm' : ''}${ref.bot ? 'b' : ''}`;
  return `[](#scm/${ref.id}${flags ? `/${flags}` : ''})`;
}

/**
 * Reads the markers back. Only the block the app itself writes at the very end
 * is trusted: the rest of the comment is other people's text, and a marker
 * typed in there must not be taken for one of ours.
 */
export function parseRefs(body: string): MergedRef[] {
  const refs: MergedRef[] = [];
  const at = body.lastIndexOf(MARKER);
  if (at < 0) return refs;
  for (const match of body.slice(at).matchAll(REF_RE)) {
    const flags = (match[2] ?? '').toLowerCase();
    const ref: MergedRef = { id: match[1]!.toLowerCase() };
    if (flags.includes('r')) ref.cleanedUp = 'removed';
    else if (flags.includes('u')) ref.cleanedUp = 'undistinguished';
    else if (flags.includes('f')) ref.cleanedUp = 'failed';
    if (flags.includes('m')) ref.manual = true;
    if (flags.includes('b')) ref.bot = true;
    refs.push(ref);
  }
  return refs;
}

/** Reddit's maximum comment length. */
export const REDDIT_COMMENT_LIMIT = 10_000;
const SAFETY_MARGIN = 250;
const MIN_SECTION_BODY = 150;

export function hasMarker(body: string): boolean {
  return MARKER_RE.test(body);
}

const FOOTER_LINE = /^[\s*_^(>]*(?:i am a bot|i'm a bot|this action was performed automatically)\b/i;
const HR_LINE = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

/**
 * Drops trailing "I am a bot, and this action was performed automatically…"
 * lines (AutoModerator's footer and similar ones), plus a horizontal rule left
 * dangling above them. Only trailing lines are touched.
 */
export function stripBotFooter(body: string): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  let stripped = false;
  for (;;) {
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
    const last = lines[lines.length - 1];
    if (last === undefined) break;
    if (last.length <= 600 && FOOTER_LINE.test(last)) {
      lines.pop();
      stripped = true;
      continue;
    }
    if (stripped && HR_LINE.test(last)) {
      lines.pop();
      continue;
    }
    break;
  }
  const out = lines.join('\n').trim();
  return out || body.trim();
}

/**
 * Makes copied text safe to repeat. A zero-width space after "u/" stops a
 * username mention from pinging that person a second time, and one inside
 * anything shaped like this app's markers stops it reading as a marker.
 * Neither changes how the text looks.
 */
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

export function neutralise(body: string): string {
  return body
    .replace(/(^|[^\w/])(\/?u\/)(?=[\w-]{3})/gi, `$1$2${ZERO_WIDTH_SPACE}`)
    .replace(/\]\(#(?=scm\/|sticky-comment-merger)/gi, `](#${ZERO_WIDTH_SPACE}`);
}

/** Key for spotting the same message pinned twice (e.g. a bot that re-posts itself). */
export function dedupeKey(body: string): string {
  return stripBotFooter(body).replace(/\s+/g, ' ').trim().toLowerCase();
}

export function absoluteLink(permalink: string): string {
  if (!permalink) return '';
  if (/^https?:\/\//i.test(permalink)) return permalink;
  return `https://www.reddit.com${permalink.startsWith('/') ? '' : '/'}${permalink}`;
}

function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~^`[\]()>#|])/g, '\\$1');
}

type Section = { head: string; body: string; link: string };

function truncationNote(link: string): string {
  return link ? `*… (cut to fit. [Read the full comment](${link}))*` : '*… (cut to fit)*';
}

/** Cuts at a paragraph, line or word boundary and closes an open code fence. */
export function truncateMarkdown(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  let cut = text.lastIndexOf('\n\n', max);
  if (cut < max * 0.6) cut = text.lastIndexOf('\n', max);
  if (cut < max * 0.6) cut = text.lastIndexOf(' ', max);
  if (cut < max * 0.5) cut = max;
  let out = text.slice(0, cut).trimEnd();
  const fences = out.match(/^\s*```/gm)?.length ?? 0;
  if (fences % 2 === 1) out += '\n```';
  return out;
}

/** Splits `budget` characters so short sections keep everything and long ones share the rest. */
export function fairShare(lengths: number[], budget: number): number[] {
  const alloc = lengths.map(() => 0);
  const order = lengths.map((_, i) => i).sort((a, b) => lengths[a]! - lengths[b]!);
  let remaining = Math.max(0, budget);
  let left = lengths.length;
  for (const i of order) {
    const share = Math.floor(remaining / left);
    const given = Math.min(lengths[i]!, share);
    alloc[i] = given;
    remaining -= given;
    left--;
  }
  return alloc;
}

function fill(template: string, subredditName: string): string {
  return template.replace(/\{subreddit\}/g, subredditName).trim();
}

function assemble(sections: Section[], omitted: number, refs: string, s: MergerSettings, subredditName: string): string {
  const blocks: string[] = [];
  const header = fill(s.header, subredditName);
  if (header) blocks.push(header);
  if (omitted > 0) {
    blocks.push(`*${omitted} older pinned comment${omitted === 1 ? ' was' : 's were'} left out to stay under Reddit's length limit.*`);
  }
  for (const section of sections) {
    // Blank lines around "---" keep it a horizontal rule (not a setext heading).
    blocks.push('---');
    if (section.head) blocks.push(section.head);
    blocks.push(section.body);
  }
  blocks.push('---');
  const footer = fill(s.footer, subredditName);
  blocks.push(footer ? `${footer} ${MARKER}${refs}` : `${MARKER}${refs}`);
  return blocks.join('\n\n');
}

/**
 * Renders the combined comment. `pins` must be sorted oldest pin first; the
 * `order` setting is applied here. The result always fits Reddit's limit, and
 * lists every entry in its invisible markers, even any left out for length.
 */
export function renderMerged(pins: PinEntry[], s: MergerSettings, subredditName: string): string {
  const refs = pins.map((p) => refMarker({ id: p.id, cleanedUp: p.cleanedUp, manual: p.manual, bot: p.bot })).join('');
  const ordered = s.order === 'newest' ? [...pins].reverse() : [...pins];
  let sections: Section[] = ordered.map((pin) => {
    const link = pin.cleanedUp === 'removed' ? '' : absoluteLink(pin.permalink);
    const name = `**${escapeMarkdown(pin.authorName)}**`;
    return {
      head: s.showAttribution ? (link ? `${name} · [original comment](${link})` : name) : '',
      body: neutralise(s.stripBotFooters ? stripBotFooter(pin.body) : pin.body.trim()),
      link,
    };
  });

  const limit = REDDIT_COMMENT_LIMIT - SAFETY_MARGIN;
  let omitted = 0;
  for (;;) {
    const full = assemble(sections, omitted, refs, s, subredditName);
    if (full.length <= limit) return full;

    const overhead = assemble(
      sections.map((x) => ({ ...x, body: '' })),
      omitted,
      refs,
      s,
      subredditName,
    ).length;
    const notes = sections.map((x) => truncationNote(x.link).length + 2);
    const budget = limit - overhead;
    const needed = notes.reduce((sum, n) => sum + n + MIN_SECTION_BODY, 0);

    if (budget < needed && sections.length > 1) {
      // Too many sections to show even a little of each: drop the oldest.
      sections = s.order === 'newest' ? sections.slice(0, -1) : sections.slice(1);
      omitted++;
      continue;
    }

    const alloc = fairShare(
      sections.map((x) => x.body.length),
      budget,
    );
    sections = sections.map((x, i) => {
      const allowed = alloc[i]!;
      if (x.body.length <= allowed) return x;
      const room = Math.max(0, allowed - notes[i]!);
      const kept = truncateMarkdown(x.body, room);
      return { ...x, body: kept ? `${kept}\n\n${truncationNote(x.link)}` : truncationNote(x.link) };
    });
    const out = assemble(sections, omitted, refs, s, subredditName);
    if (out.length <= REDDIT_COMMENT_LIMIT) return out;
    // Only reachable with an enormous header/footer: hard cut, keep the markers.
    const tail = `\n\n${MARKER}${refs}`;
    return `${out.slice(0, Math.max(0, REDDIT_COMMENT_LIMIT - tail.length))}${tail}`;
  }
}
