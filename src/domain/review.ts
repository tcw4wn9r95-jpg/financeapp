import { addMonths, compareMonths, monthOf } from './dates';
import { maskNames, redactMerchant } from './learn';
import { defaultFor } from './budget';
import type { Allocation, BaseRecord, BudgetDefault, BudgetOverride, Category, Cents, MonthKey, Transaction } from './types';

/**
 * Review one spending line with Claude (D-119): Claude reads what was really
 * spent on the line, month by month and payment by payment, against what was
 * planned, and proposes a better plan: a usual monthly amount from a month on,
 * plus months that need their own amount (seasonal costs, a yearly renewal).
 * The household then applies it as is, edits it, or asks Claude to change it.
 * Nothing leaves the device but the masked line name, amounts, dates and the
 * shop or payee with names, IBANs and card numbers removed.
 */

/** Months of spending history sent. */
export const REVIEW_HISTORY = 24;
/** Months ahead the proposal may touch. */
export const REVIEW_AHEAD = 24;
/** Payments sent, newest first. */
export const REVIEW_MAX_PAYMENTS = 300;

export interface ReviewMonth {
  month: MonthKey;
  /** What the budget planned that month; undefined before the budget started. */
  planned?: Cents;
  /** Spent on the line (refunds netted), as a positive amount. */
  spent: Cents;
}

export interface ReviewPayment {
  date: string;
  merchant: string;
  /** Positive = spent, negative = refund. */
  amount: Cents;
}

export interface ReviewData {
  name: string;
  group: 'fixed' | 'variable';
  current: MonthKey;
  usualNow: Cents;
  /** The plan as it stands for the months ahead (this month first). */
  ahead: { month: MonthKey; planned: Cents }[];
  history: ReviewMonth[];
  payments: ReviewPayment[];
}

/** A line's spending per month and its payments, from what was filed under it. */
export function lineSpending(
  categoryId: string,
  transactions: readonly Transaction[],
  allocations: readonly Allocation[],
  from: MonthKey,
  through: MonthKey,
): { byMonth: Map<MonthKey, Cents>; rows: { tx: Transaction; amount: Cents }[] } {
  const byId = new Map(transactions.map((x) => [x.id, x]));
  const byMonth = new Map<MonthKey, Cents>();
  const rows: { tx: Transaction; amount: Cents }[] = [];
  for (const a of allocations) {
    if (a.targetId !== categoryId || a.targetType === 'transfer') continue;
    const tx = byId.get(a.transactionId);
    if (!tx) continue;
    const m = monthOf(tx.date);
    if (compareMonths(m, from) < 0 || compareMonths(m, through) > 0) continue;
    byMonth.set(m, (byMonth.get(m) ?? 0) - a.amount);
    rows.push({ tx, amount: -a.amount });
  }
  rows.sort((x, y) => y.tx.date.localeCompare(x.tx.date));
  return { byMonth, rows };
}

export function reviewData(o: {
  category: Category;
  current: MonthKey;
  usualNow: Cents;
  plannedIn: (m: MonthKey) => Cents | undefined;
  transactions: readonly Transaction[];
  allocations: readonly Allocation[];
  names: readonly string[];
}): ReviewData {
  const first = addMonths(o.current, -(REVIEW_HISTORY - 1));
  const { byMonth, rows } = lineSpending(o.category.id, o.transactions, o.allocations, first, o.current);
  // Start at the first month with spending or a plan: no long run of empty months.
  const months = Array.from({ length: REVIEW_HISTORY }, (_, i) => addMonths(first, i));
  const start = months.findIndex((m) => byMonth.has(m) || (o.plannedIn(m) ?? 0) > 0);
  const history = (start < 0 ? [] : months.slice(start)).map((m) => {
    const planned = o.plannedIn(m);
    return { month: m, spent: byMonth.get(m) ?? 0, ...(planned !== undefined ? { planned } : {}) };
  });
  return {
    name: maskNames(o.category.name, o.names),
    group: o.category.groupId === 'fixed' ? 'fixed' : 'variable',
    current: o.current,
    usualNow: o.usualNow,
    ahead: Array.from({ length: 12 }, (_, i) => addMonths(o.current, i)).map((m) => ({ month: m, planned: o.plannedIn(m) ?? o.usualNow })),
    history,
    payments: rows.slice(0, REVIEW_MAX_PAYMENTS).map((r) => ({ date: r.tx.date, merchant: redactMerchant(r.tx, o.names), amount: r.amount })),
  };
}

const eur = (c: Cents) => Math.round(c) / 100;

export const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'Two or three plain sentences: how the plan compares with what is really spent.' },
    observations: { type: 'array', items: { type: 'string' }, description: 'Up to 5 short findings from the data (trends, seasonality, one-off spikes, merchants driving the cost).' },
    monthly: { type: 'number', description: 'Proposed usual monthly amount in euros (may equal the current one).' },
    from: { type: 'string', description: 'First month (YYYY-MM) the usual amount applies; this month or later.' },
    exceptions: {
      type: 'array',
      description: 'Months that need their own amount instead of the usual one (YYYY-MM, euros, short reason). Empty if none.',
      items: {
        type: 'object',
        properties: { month: { type: 'string' }, amount: { type: 'number' }, reason: { type: 'string' } },
        required: ['month', 'amount', 'reason'],
        additionalProperties: false,
      },
    },
    reasoning: { type: 'string', description: 'One or two sentences on why this proposal.' },
  },
  required: ['summary', 'observations', 'monthly', 'from', 'exceptions', 'reasoning'],
  additionalProperties: false,
} as const;

export function reviewSystemPrompt(): string {
  return [
    'You help a household in Luxembourg plan its monthly budget. They track spending after the fact from bank statements and want a plan that matches reality.',
    'You get one budget line: what was planned and what was really spent each month, and the individual payments (merchant names are as the bank wrote them; personal names are removed).',
    'Propose a better plan for this line: a usual monthly amount from a given month on, plus months that need their own amount when the data shows a pattern (a yearly renewal, seasonal costs such as winter heating or summer holidays, December). Ignore clear one-offs unless they recur.',
    'Base every number on the data. Prefer a realistic amount over an optimistic one; round to sensible amounts (to 5 or 10 euros). If the current plan already fits, say so and keep it.',
    'Write in plain English, short and concrete, with amounts in euros. All amounts in your answer are euros.',
    'When the household asks for a change, answer with the full revised proposal.',
  ].join('\n');
}

export function reviewOpening(d: ReviewData): string {
  const lines = [
    `Budget line: ${d.name} (${d.group === 'fixed' ? 'fixed expense' : 'variable expense'}).`,
    `This month is ${d.current} (still in progress; statements arrive at month end, so it may be incomplete).`,
    `Usual monthly amount now: ${eur(d.usualNow)} EUR.`,
    '',
    'Month, planned EUR, spent EUR:',
    ...d.history.map((h) => `${h.month}, ${h.planned === undefined ? 'no budget yet' : eur(h.planned)}, ${eur(h.spent)}`),
    '',
    'Plan for the next 12 months as it stands (month, planned EUR):',
    ...d.ahead.map((a) => `${a.month}, ${eur(a.planned)}`),
    '',
    `Payments, newest first (date, merchant, EUR spent; negative = refund)${d.payments.length >= REVIEW_MAX_PAYMENTS ? `, the latest ${REVIEW_MAX_PAYMENTS}` : ''}:`,
    ...(d.payments.length ? d.payments.map((p) => `${p.date}, ${p.merchant}, ${eur(p.amount)}`) : ['(none)']),
  ];
  return lines.join('\n');
}

export interface ReviewProposal {
  summary: string;
  observations: string[];
  monthly: Cents;
  from: MonthKey;
  exceptions: { month: MonthKey; amount: Cents; reason: string }[];
  reasoning: string;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const toCents = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : undefined);

/**
 * Claude's answer, checked: amounts are non-negative euros, months are real and
 * within the planning window (this month to REVIEW_AHEAD months on). Anything
 * else is dropped; an answer without a usable monthly amount is rejected.
 */
export function readReview(raw: unknown, current: MonthKey): ReviewProposal | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const monthly = toCents(r.monthly);
  if (monthly === undefined) return undefined;
  const last = addMonths(current, REVIEW_AHEAD - 1);
  const inWindow = (m: unknown): m is MonthKey => typeof m === 'string' && MONTH.test(m) && compareMonths(m, current) >= 0 && compareMonths(m, last) <= 0;
  const from = inWindow(r.from) ? r.from : current;
  const seen = new Set<string>();
  const exceptions: ReviewProposal['exceptions'] = [];
  for (const e of Array.isArray(r.exceptions) ? r.exceptions : []) {
    if (!e || typeof e !== 'object') continue;
    const x = e as Record<string, unknown>;
    const amount = toCents(x.amount);
    if (!inWindow(x.month) || amount === undefined || seen.has(x.month)) continue;
    seen.add(x.month);
    exceptions.push({ month: x.month, amount, reason: typeof x.reason === 'string' ? x.reason : '' });
  }
  exceptions.sort((a, b) => compareMonths(a.month, b.month));
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return {
    summary: text(r.summary),
    observations: (Array.isArray(r.observations) ? r.observations : []).map(text).filter(Boolean).slice(0, 5),
    monthly,
    from,
    exceptions,
    reasoning: text(r.reasoning),
  };
}

/**
 * Applying a proposal (D-119): the usual amount from its month on, and from
 * that month on the line's own month amounts are replaced by the proposal's
 * exceptions (Claude saw them in the plan ahead and keeps the ones that still
 * fit). Usual-amount changes already planned for later months stay. Pure: it
 * returns what to write and what to delete.
 */
export function reviewChanges(
  defaults: readonly BudgetDefault[],
  overrides: readonly BudgetOverride[],
  categoryId: string,
  p: Pick<ReviewProposal, 'monthly' | 'from' | 'exceptions'>,
  note: string,
  stamp: () => BaseRecord,
): { put: { defaults: BudgetDefault[]; overrides: BudgetOverride[] }; remove: { defaults: string[]; overrides: string[] } } {
  const now = new Date().toISOString();
  const put = { defaults: [] as BudgetDefault[], overrides: [] as BudgetOverride[] };
  const remove = { defaults: [] as string[], overrides: [] as string[] };
  const usualAt = defaultFor(defaults, categoryId, p.from)?.monthlyAmount ?? 0;
  if (usualAt !== p.monthly) {
    const same = defaults.find((d) => d.categoryId === categoryId && d.effectiveFrom === p.from);
    put.defaults.push(same ? { ...same, monthlyAmount: p.monthly, updatedAt: now } : { ...(stamp() as BudgetDefault), categoryId, monthlyAmount: p.monthly, effectiveFrom: p.from });
  }
  const mine = overrides.filter((o) => o.categoryId === categoryId && compareMonths(o.month, p.from) >= 0);
  for (const e of p.exceptions) {
    const same = overrides.find((o) => o.categoryId === categoryId && o.month === e.month);
    const text = e.reason ? `${note}: ${e.reason}` : note;
    put.overrides.push(same ? { ...same, amount: e.amount, note: text, updatedAt: now } : { ...(stamp() as BudgetOverride), categoryId, month: e.month, amount: e.amount, note: text });
  }
  for (const o of mine) if (!p.exceptions.some((e) => e.month === o.month)) remove.overrides.push(o.id);
  return { put, remove };
}

/** The plan in one month after the changes (what the budget will show). */
export function plannedAfter(
  defaults: readonly BudgetDefault[],
  overrides: readonly BudgetOverride[],
  categoryId: string,
  ch: ReturnType<typeof reviewChanges>,
  month: MonthKey,
): Cents {
  const ds = [...defaults.filter((d) => !ch.put.defaults.some((x) => x.id === d.id)), ...ch.put.defaults];
  const os = [...overrides.filter((o) => !ch.remove.overrides.includes(o.id) && !ch.put.overrides.some((x) => x.id === o.id)), ...ch.put.overrides];
  const o = os.find((x) => x.categoryId === categoryId && x.month === month);
  return o ? o.amount : (defaultFor(ds, categoryId, month)?.monthlyAmount ?? 0);
}
