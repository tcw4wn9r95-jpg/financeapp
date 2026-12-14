import { describe, expect, it } from 'vitest';
import { defaultFor } from './budget';
import { plannedAfter, readReview, reviewChanges, reviewData, reviewOpening } from './review';
import { World } from './testkit';

const stamp = (() => {
  let n = 0;
  return () => ({ id: `new-${++n}`, createdAt: '', updatedAt: '', source: 'manual' as const });
})();

function world() {
  const w = new World('2026-01');
  w.account('bank');
  w.category('heating', 'variable', 'reset');
  w.category('other', 'variable', 'reset');
  w.setDefault('heating', 10000);
  w.spend('bank', '2026-01-15', 18000, 'heating');
  w.spend('bank', '2026-02-15', 16000, 'heating');
  w.spend('bank', '2026-07-15', 4000, 'heating');
  w.spend('bank', '2026-07-20', 999, 'other');
  return w;
}

const planned = (w: World) => (m: string) =>
  m < w.startMonth ? undefined : (w.overrides.find((o) => o.categoryId === 'heating' && o.month === m)?.amount ?? defaultFor(w.defaults, 'heating', m)?.monthlyAmount ?? 0);

describe('reviewData (D-119)', () => {
  it('sends the line’s months and payments, not other lines', () => {
    const w = world();
    const d = reviewData({ category: w.categories[0]!, current: '2026-08', usualNow: 10000, plannedIn: planned(w), transactions: w.transactions, allocations: w.allocations, names: [] });
    expect(d.history[0]).toEqual({ month: '2026-01', planned: 10000, spent: 18000 });
    expect(d.history.find((h) => h.month === '2026-07')!.spent).toBe(4000);
    expect(d.history.at(-1)!.month).toBe('2026-08');
    expect(d.payments.map((p) => p.amount)).toEqual([4000, 16000, 18000]);
    expect(d.ahead).toHaveLength(12);
    expect(reviewOpening(d)).toContain('2026-01, 100, 180');
  });

  it('masks household names in the line name', () => {
    const w = world();
    w.categories[0]!.name = 'Pocket money Alex';
    const d = reviewData({ category: w.categories[0]!, current: '2026-08', usualNow: 0, plannedIn: planned(w), transactions: w.transactions, allocations: w.allocations, names: ['Alex Example'] });
    expect(d.name).toBe('Pocket money Person 1');
  });
});

describe('readReview (D-119)', () => {
  it('reads euros as cents and keeps months in the window', () => {
    const p = readReview(
      {
        summary: 's',
        observations: ['a', '', 'b'],
        monthly: 120.5,
        from: '2026-09',
        exceptions: [
          { month: '2026-12', amount: 200, reason: 'winter' },
          { month: '2025-12', amount: 200, reason: 'past' },
          { month: '2026-12', amount: 300, reason: 'dup' },
          { month: '2027-01', amount: -5, reason: 'negative' },
        ],
        reasoning: 'r',
      },
      '2026-08',
    )!;
    expect(p.monthly).toBe(12050);
    expect(p.observations).toEqual(['a', 'b']);
    expect(p.exceptions).toEqual([{ month: '2026-12', amount: 20000, reason: 'winter' }]);
  });

  it('rejects an answer without a usable amount and clamps a bad start month', () => {
    expect(readReview({ monthly: 'lots' }, '2026-08')).toBeUndefined();
    expect(readReview({ monthly: 50, from: '2020-01' }, '2026-08')!.from).toBe('2026-08');
  });
});

describe('reviewChanges (D-119)', () => {
  it('sets the usual amount from a month, replaces own months from then on, keeps earlier ones', () => {
    const w = world();
    w.override('heating', '2026-03', 5000); // before: kept
    w.override('heating', '2026-10', 7000); // after, not in the proposal: replaced
    const ch = reviewChanges(w.defaults, w.overrides, 'heating', { monthly: 12000, from: '2026-09', exceptions: [{ month: '2026-12', amount: 25000, reason: 'winter' }] }, 'Claude review', stamp);
    expect(ch.put.defaults).toHaveLength(1);
    expect(ch.put.defaults[0]).toMatchObject({ monthlyAmount: 12000, effectiveFrom: '2026-09' });
    expect(ch.put.overrides[0]).toMatchObject({ month: '2026-12', amount: 25000, note: 'Claude review: winter' });
    expect(ch.remove.overrides).toEqual(['o-1']);
    const at = (m: string) => plannedAfter(w.defaults, w.overrides, 'heating', ch, m);
    expect(at('2026-03')).toBe(5000);
    expect(at('2026-08')).toBe(10000);
    expect(at('2026-10')).toBe(12000);
    expect(at('2026-12')).toBe(25000);
  });

  it('writes nothing when the proposal is the current plan', () => {
    const w = world();
    const ch = reviewChanges(w.defaults, w.overrides, 'heating', { monthly: 10000, from: '2026-09', exceptions: [] }, 'x', stamp);
    expect(ch.put.defaults).toEqual([]);
    expect(ch.put.overrides).toEqual([]);
    expect(ch.remove.overrides).toEqual([]);
  });

  it('keeps usual-amount changes already planned for later', () => {
    const w = world();
    w.setDefault('heating', 3000, '2027-06');
    const ch = reviewChanges(w.defaults, w.overrides, 'heating', { monthly: 12000, from: '2026-09', exceptions: [] }, 'x', stamp);
    expect(plannedAfter(w.defaults, w.overrides, 'heating', ch, '2027-05')).toBe(12000);
    expect(plannedAfter(w.defaults, w.overrides, 'heating', ch, '2027-06')).toBe(3000);
  });
});
