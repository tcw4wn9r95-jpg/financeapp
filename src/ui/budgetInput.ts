import type { BudgetInput } from '../domain/budget';
import { freeSavingsByMonth } from '../domain/buckets';
import { addMonths, currentMonth } from '../domain/dates';
import { eventPlans, nextBills } from '../domain/plan';
import type { Account, Allocation, BudgetDefault, BudgetOverride, Category, Cents, EventFund, Id, MonthKey, Provision, Settings, Transaction } from '../domain/types';

export interface BudgetSources {
  settings: Settings;
  categories: readonly Category[];
  defaults: readonly BudgetDefault[];
  overrides: readonly BudgetOverride[];
  accounts: readonly Account[];
  transactions: readonly Transaction[];
  allocations: readonly Allocation[];
  events: readonly EventFund[];
  provisions: readonly Provision[];
}

/**
 * The budget input from the stored data. When provisions are kept in a
 * savings account and a savings category collects leftovers (the Emergency
 * fund), that category holds whatever the account has beyond what provisions
 * and trips need (D-75), so Ready to assign shows only money free to spend.
 */
function heldTargets(rows: readonly { categoryId: Id; month: MonthKey; held: Cents }[]): Map<Id, Map<MonthKey, Cents>> {
  const out = new Map<Id, Map<MonthKey, Cents>>();
  for (const r of rows) out.set(r.categoryId, (out.get(r.categoryId) ?? new Map()).set(r.month, r.held));
  return out;
}

export function buildBudgetInput(s: BudgetSources): BudgetInput {
  const base: BudgetInput = {
    startMonth: s.settings.budgetStartMonth,
    // Trips are budgeted by their dated parts (D-54).
    plans: eventPlans(s.events, s.allocations, s.transactions),
    categories: s.categories,
    defaults: s.defaults,
    overrides: s.overrides,
    accounts: s.accounts,
    transactions: s.transactions,
    allocations: s.allocations,
    ...(s.settings.sweepTargetCategoryId ? { sweepTargetCategoryId: s.settings.sweepTargetCategoryId } : {}),
    // Overspending covered, kept apart from the budget (D-94).
    ...(s.settings.covers?.length ? { covers: s.settings.covers } : {}),
    // What provisions were told they hold (D-115).
    ...(s.settings.provisionHeld?.length ? { heldTargets: heldTargets(s.settings.provisionHeld) } : {}),
    // A provision that holds its next bill stops taking money (D-114).
    ...(s.provisions.length ? { nextBills: nextBills(s.provisions, s.settings.budgetStartMonth, addMonths(currentMonth(), 36)) } : {}),
  };
  // The savings line takes whatever is not planned (D-120); it replaces free savings (D-75).
  const residual = savingsLineId(s.settings, s.categories);
  if (residual) return { ...base, residualCategoryId: residual };
  const savingsId = s.settings.sweepTargetCategoryId;
  const accountId = s.settings.provisionsAccountId;
  if (!accountId || !savingsId || s.settings.freeSavingsAuto === false) return base;
  if (!s.categories.some((c) => c.id === savingsId && !c.isIncome && !c.archivedAt)) return base;
  const free = freeSavingsByMonth(base, s.provisions, s.events, accountId, currentMonth());
  return { ...base, availableTargets: new Map([[savingsId, free]]) };
}

/**
 * The savings line (D-120): the line that collects leftovers, when it is a
 * savings line, else the first savings line. Undefined when there is none.
 */
export function savingsLineId(settings: Pick<Settings, 'sweepTargetCategoryId'>, categories: readonly Category[]): Id | undefined {
  const savings = categories.filter((c) => c.groupId === 'savings' && !c.isIncome && !c.archivedAt).sort((a, b) => a.sortOrder - b.sortOrder);
  return savings.find((c) => c.id === settings.sweepTargetCategoryId)?.id ?? savings[0]?.id;
}
