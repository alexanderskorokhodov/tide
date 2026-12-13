/**
 * Local instrument search over the source's catalog (ADR-0018): built once, filtered on every
 * keystroke with no network call. Pure (no DOM): ranks, groups and decides when the remote search
 * is still needed.
 */
import { INSTRUMENT_GROUPS, type InstrumentGroup, type InstrumentMatch } from '../../data/source';

interface Entry {
  m: InstrumentMatch;
  sym: string;
  name: string;
  words: string[];
  group: InstrumentGroup;
}

const GROUP_RANK = Object.fromEntries(INSTRUMENT_GROUPS.map((g, i) => [g, i])) as Record<InstrumentGroup, number>;

export interface LocalResult {
  matches: InstrumentMatch[];
  /** Matches before the limit. */
  total: number;
  /** True when the remote search should still be asked (nothing chartable found locally, or the list is incomplete). */
  needsRemote: boolean;
}

export class InstrumentIndex {
  private readonly entries: Entry[];

  constructor(items: readonly InstrumentMatch[], private readonly complete = true) {
    this.entries = items.map((m) => {
      const name = m.name.toUpperCase();
      return { m, sym: m.symbol.toUpperCase(), name, words: name.split(/[^\p{L}\p{N}]+/u).filter(Boolean), group: m.group ?? 'other' };
    });
  }

  get size(): number {
    return this.entries.length;
  }

  /** Ticker exact → ticker prefix → name word prefix → substring; chartable first; then group, shorter ticker. */
  search(query: string, limit = 50): LocalResult {
    const q = query.trim().toUpperCase();
    if (!q) return { matches: [], total: 0, needsRemote: false };
    const tokens = q.split(/\s+/).filter(Boolean);
    const scored: { e: Entry; s: number }[] = [];
    for (const e of this.entries) {
      let s: number;
      if (e.sym === q) s = 0;
      else if (e.sym.startsWith(q)) s = 1;
      else if (tokens.every((t) => e.words.some((w) => w.startsWith(t)))) s = 2;
      else if (e.name.includes(q) || e.sym.includes(q)) s = 3;
      else continue;
      scored.push({ e, s });
    }
    scored.sort(
      (a, b) =>
        Number(b.e.m.supported) - Number(a.e.m.supported) ||
        a.s - b.s ||
        GROUP_RANK[a.e.group] - GROUP_RANK[b.e.group] ||
        a.e.sym.length - b.e.sym.length ||
        (a.e.sym < b.e.sym ? -1 : a.e.sym > b.e.sym ? 1 : 0),
    );
    const matches = scored.slice(0, limit).map((x) => x.e.m);
    return { matches, total: scored.length, needsRemote: !this.complete || !matches.some((m) => m.supported) };
  }

  /** Browsing view: groups in display order, chartable first, `perGroup` rows each. */
  browse(perGroup = 30): { group: InstrumentGroup; total: number; items: InstrumentMatch[] }[] {
    const by = new Map<InstrumentGroup, Entry[]>();
    for (const e of this.entries) (by.get(e.group) ?? by.set(e.group, []).get(e.group)!).push(e);
    return INSTRUMENT_GROUPS.filter((g) => by.has(g)).map((g) => {
      const list = by.get(g)!;
      // crypto: USD quotes first (the pairs people look for); otherwise alphabetical as listed
      const pick = g === 'crypto' ? [...list].sort((a, b) => Number(b.sym.endsWith('/USD')) - Number(a.sym.endsWith('/USD'))) : list;
      return { group: g, total: list.length, items: pick.slice(0, perGroup).map((e) => e.m) };
    });
  }
}
