import { describe, expect, it } from 'vitest';
import { computeBudget } from './budget';
import { World } from './testkit';

function world() {
  const w = new World('2026-01');
  w.account('bank');
  w.income('salary');
  w.category('rent', 'fixed', 'reset');
  w.category('food', 'variable', 'reset');
  w.category('savings', 'savings', 'roll');
  w.setDefault('rent', 100000);
  w.setDefault('food', 50000);
  w.setDefault('savings', 30000); // ignored: the savings line is never planned
  w.earn('bank', '2026-01-01', 300000, 'salary');
  w.spend('bank', '2026-01-05', 100000, 'rent');
  w.spend('bank', '2026-01-20', 40000, 'food');
  w.earn('bank', '2026-02-01', 300000, 'salary');
  w.spend('bank', '2026-02-05', 100000, 'rent');
  w.spend('bank', '2026-02-20', 70000, 'food'); // 200 over
  return w;
}

describe('savings line takes what is left (D-120)', () => {
  it('collects unplanned income, leftovers and overspending; unplanned money stays at zero', () => {
    const w = world();
    const [jan, feb, mar] = computeBudget({ ...w.input(), residualCategoryId: 'savings' }, '2026-03');
    expect(jan!.readyToAssign).toBe(0);
    expect(jan!.categories.get('savings')).toMatchObject({ assigned: 150000, available: 150000 });
    // February: 1,500 unplanned, plus food's 100 left from January.
    expect(feb!.categories.get('savings')!.assigned).toBe(160000);
    expect(feb!.readyToAssign).toBe(0);
    // March: no income yet, lines planned anyway, food's 200 overspend comes out of savings.
    expect(mar!.categories.get('savings')!.assigned).toBe(-150000 - 20000);
    expect(mar!.readyToAssign).toBe(0);
  });

  it('keeps the invariant: savings hold the cash no other line holds', () => {
    const w = world();
    const feb = computeBudget({ ...w.input(), residualCategoryId: 'savings' }, '2026-02').at(-1)!;
    const held = [...feb.categories.values()].reduce((s, c) => s + c.available, 0);
    expect(held + feb.readyToAssign).toBe(300000 * 2 - 100000 * 2 - 40000 - 70000);
  });

  it('without a savings line nothing changes', () => {
    const w = world();
    const jan = computeBudget(w.input(), '2026-01')[0]!;
    expect(jan.categories.get('savings')!.assigned).toBe(30000);
    expect(jan.readyToAssign).toBe(300000 - 180000);
  });
});
