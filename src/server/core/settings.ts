import type {
  AuthorKind,
  Backfill,
  CleanupAction,
  CleanupScope,
  MergerSettings,
  Order,
} from './types';

/** Must match the defaults in devvit.json. Used when a value is missing or invalid. */
export const DEFAULT_SETTINGS: MergerSettings = {
  includeSources: new Set<AuthorKind>(['automod', 'app', 'mod']),
  ignoredUsers: new Set(),
  minPins: 2,
  backfill: 'log',
  botComments: false,
  botAccounts: new Set(),
  header: '📌 **Pinned messages for this thread**',
  footer:
    '^(Reddit only allows one pinned comment, so these were combined.) [^(Contact the mods)](https://www.reddit.com/message/compose/?to=r/{subreddit})',
  order: 'oldest',
  showAttribution: true,
  stripBotFooters: true,
  cleanupAction: 'none',
  cleanupScope: 'bots',
  cleanupExempt: new Set(),
  maxRepinsPerHour: 6,
};

/**
 * Settings come back keyed by field name. Grouped fields are expected to be
 * flattened, but nested group objects are handled too in case they aren't.
 */
function flatten(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(out, flatten(value as Record<string, unknown>));
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Select fields may arrive as a string or a one-element array. */
function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') return [value];
  return [];
}

function usernames(value: unknown): Set<string> {
  if (typeof value !== 'string') return new Set();
  return new Set(
    value
      .split(/[\s,]+/)
      .map((name) => name.trim().replace(/^\/?u\//i, '').toLowerCase())
      .filter(Boolean),
  );
}

function int(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

const KINDS: readonly AuthorKind[] = ['automod', 'app', 'mod'];

export function parseSettings(raw: Record<string, unknown> | undefined): MergerSettings {
  const s = flatten(raw ?? {});
  const d = DEFAULT_SETTINGS;
  const sources =
    s.includeSources === undefined
      ? d.includeSources
      : new Set(list(s.includeSources).filter((k): k is AuthorKind => (KINDS as readonly string[]).includes(k)));
  return {
    includeSources: sources,
    ignoredUsers: usernames(s.ignoredUsers),
    minPins: int(s.minPins, d.minPins, 1, 50),
    backfill: pick<Backfill>(s.backfill, ['log', 'distinguished'], d.backfill),
    botComments: bool(s.botComments, d.botComments),
    botAccounts: usernames(s.botAccounts),
    header: text(s.header, d.header),
    footer: text(s.footer, d.footer),
    order: pick<Order>(s.order, ['oldest', 'newest'], d.order),
    showAttribution: bool(s.showAttribution, d.showAttribution),
    stripBotFooters: bool(s.stripBotFooters, d.stripBotFooters),
    cleanupAction: pick<CleanupAction>(
      s.cleanupAction,
      ['none', 'undistinguish', 'undistinguish_or_remove', 'remove'],
      d.cleanupAction,
    ),
    cleanupScope: pick<CleanupScope>(s.cleanupScope, ['bots', 'all'], d.cleanupScope),
    cleanupExempt: usernames(s.cleanupExempt),
    maxRepinsPerHour: int(s.maxRepinsPerHour, d.maxRepinsPerHour, 1, 60),
  };
}
