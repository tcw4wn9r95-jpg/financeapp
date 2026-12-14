import { useMemo, useState, type FormEvent } from 'react';
import type { BudgetMonth, CategoryMonth } from '../../domain/budget';
import { addMonths, compareMonths, currentMonth, formatDate, isMonthKey, monthOf } from '../../domain/dates';
import { transferRows } from '../../domain/flows';
import { formatMoney, formatMoneyInput, parseMoney } from '../../domain/money';
import { heldPlan, parseRecurrence } from '../../domain/plan';
import { monthCashPlan } from '../../domain/forecast';
import type { Category, CategoryGroup, MonthKey, Provision, Transaction } from '../../domain/types';
import { monthName, t } from '../../i18n';
import { backdateToStart, removeDefault, saveMonthPlan, saveSettings, resetOverride, setDefaultFrom, setOverride, setProvisionHeld } from '../actions';
import { backdateDefaults, defaultFor, futureChanges, invested } from '../../domain/budget';
import { Dialog } from '../components/Dialog';
import { CategoryTransactions } from '../components/CategoryTransactions';
import { TransactionDialog } from './TransactionsPage';
import { MoneyField, TextField, useMoneyInput } from '../components/fields';
import { Money } from '../components/Money';
import { MonthNav } from '../components/MonthNav';
import { ReadyToAssign } from '../components/ReadyToAssign';
import { CloseMonthBanner, MonthStatus } from '../components/CloseMonth';
import { LoanLinesBanner } from '../components/LoanLines';
import { MonthOneOffs } from '../components/OneOffs';
import { LineReviewDialog, reviewable } from '../components/LineReview';
import { useToast } from '../components/Toast';
import { useBudgetInput, useBudgetMonth, useDocumentTitle, useSettings, useStore, useVault } from '../hooks';
import { groupLabel, rolloverLabel } from '../labels';
import { href, navigate, useRoute } from '../router';

/** "Keep as is" hides the hint until the app is reopened. */
let lateDismissed = false;

/** Monthly amounts that start after this month although the budget starts earlier: offer to carry them back (D-45). */
function LateAmounts({ month }: { month: MonthKey }) {
  const vault = useVault();
  const notify = useToast();
  const settings = useSettings();
  const defaults = useStore('budgetDefaults');
  const [hidden, setHidden] = useState(lateDismissed);
  const late = backdateDefaults(defaults, settings.budgetStartMonth)
    .map((d) => defaults.find((x) => x.id === d.id)!)
    .filter((d) => compareMonths(d.effectiveFrom, month) > 0);
  // Only when no category starts at the budget start: a set-up made before the
  // start was moved. Amounts deliberately starting later are left alone (D-47).
  const categoriesWithAmounts = new Set(defaults.map((d) => d.categoryId)).size;
  const anyFromStart = defaults.some((d) => compareMonths(d.effectiveFrom, settings.budgetStartMonth) <= 0);
  const sameMonth = new Set(late.map((d) => d.effectiveFrom)).size === 1;
  if (late.length < 2 || !sameMonth || hidden || settings.lateAmountsKept || anyFromStart || late.length < categoriesWithAmounts / 2) return null;
  const from = late.map((d) => d.effectiveFrom).sort()[0]!;
  return (
    <div className="notice notice-warn" role="status">
      <p>⚠ {t('budget.lateAmounts', { n: late.length, month: monthName(from) })}</p>
      <button
        type="button"
        className="button button-primary"
        onClick={() => void backdateToStart(vault).then((n) => notify(t(n === 1 ? 'settings.startMovedOne' : 'settings.startMoved', { n, month: monthName(settings.budgetStartMonth) })))}
      >
        {t('budget.applyFromStart', { month: monthName(settings.budgetStartMonth) })}
      </button>{' '}
      <button type="button" className="button button-quiet" onClick={() => { lateDismissed = true; setHidden(true); void saveSettings(vault, { lateAmountsKept: true }); }}>{t('budget.keepLate')}</button>
    </div>
  );
}

/** How much has gone into investments so far (D-57). */
function InvestedLine({ month }: { month: MonthKey }) {
  const input = useBudgetInput();
  const inv = useMemo(() => invested(input, month), [input, month]);
  return (
    <p className="invested-line">
      <span>{t('invest.total')} <strong><Money cents={inv.total} /></strong></span>
      <span className="muted">
        <Money cents={inv.year} /> {t('invest.thisYear')} · <Money cents={inv.month} /> {t('invest.thisMonth')}
      </span>
    </p>
  );
}

export function BudgetPage() {
  useDocumentTitle(t('nav.budget'));
  const route = useRoute();
  const param = route.path[1];
  const month = param && isMonthKey(param) ? param : currentMonth();
  const settings = useSettings();
  const budget = useBudgetMonth(month);
  const categories = useStore('categories');
  const [editing, setEditing] = useState<Category | null>(null);
  const [planning, setPlanning] = useState<Category | null>(null);
  const provisions = useStore('provisions');
  // A provision whose bill date has passed, or that has not started, with nothing in it this month is not shown (D-76).
  const finished = (c: Category, m: MonthKey, cm: CategoryMonth | undefined) => {
    const p = c.groupId === 'provisions' ? provisions.find((x) => x.categoryId === c.id) : undefined;
    if (!p || !cm) return false;
    const empty = cm.assigned === 0 && cm.activity === 0 && Math.abs(cm.available) < 100;
    const expired = !parseRecurrence(p.recurrence) && compareMonths(monthOf(p.dueDate), m) < 0;
    const notStarted = !!p.startDate && compareMonths(monthOf(p.startDate), m) > 0;
    return empty && (expired || notStarted);
  };
  const setMonth = (m: MonthKey) => navigate(`budget/${m}`);

  const expense = categories.filter((c) => !c.isIncome && !c.archivedAt);

  return (
    <>
      <h1>{t('nav.budget')}</h1>
      <MonthNav month={month} onChange={setMonth} />
      <MonthStatus key={month} month={month} />
      {!budget ? (
        <p className="notice">
          {t('budget.beforeStart', { month: monthName(settings.budgetStartMonth) })}{' '}
          <button type="button" className="link-button" onClick={() => setMonth(settings.budgetStartMonth)}>
            {t('budget.goToStart')}
          </button>
        </p>
      ) : (
        <>
          <LateAmounts month={month} />
          <ReadyToAssign month={budget} />
          <CloseMonthBanner />
          <LoanLinesBanner />
          {expense.length === 0 && (
            <p className="notice">
              {t('budget.noCategories')} <a href={href('categories')}>{t('budget.addCategories')}</a>
            </p>
          )}
          <IncomeSection month={month} budget={budget} onPlan={setPlanning} />
          {BUDGET_ORDER.map((g) => {
            const cats = expense.filter((c) => c.groupId === g && !finished(c, month, budget.categories.get(c.id))).sort((a, b) => a.sortOrder - b.sortOrder);
            if (cats.length === 0) return null;
            const rows = cats.map((c) => [c, budget.categories.get(c.id)!] as const);
            const planned = rows.reduce((s, [, m]) => s + m.assigned, 0);
            return (
              <section key={g} className={`group kind-${g}`} aria-labelledby={`g-${g}`}>
                <div className="group-head">
                  <h2 id={`g-${g}`}>{groupLabel(g)}</h2>
                  <span className="muted">
                    {t('budget.plannedTotal')} <Money cents={planned} />
                  </span>
                </div>
                {g === 'investments' && <InvestedLine month={month} />}
                <ul className="rows">
                  {rows.map(([c, m]) => (
                    <BudgetRow key={c.id} category={c} m={m} onEdit={() => setEditing(c)} />
                  ))}
                </ul>
              </section>
            );
          })}
          <MonthOneOffs month={month} />
          <SavingsSection month={month} budget={budget} onEdit={setEditing} />
        </>
      )}
      {editing && budget && (
        <AssignDialog
          category={editing}
          month={month}
          m={budget.categories.get(editing.id)!}
          onClose={() => setEditing(null)}
          onPlan={() => {
            setPlanning(editing);
            setEditing(null);
          }}
        />
      )}
      {planning && <MonthPlanDialog category={planning} month={month} onClose={() => setPlanning(null)} />}
    </>
  );
}

/** One category: tap to change what is assigned. The bar shows how much of the money has been used. */
function BudgetRow({ category, m, onEdit }: { category: Category; m: CategoryMonth; onEdit: () => void }) {
  // Planning first (D-110): the line shows what was planned; spent and the gap to the plan under it.
  // Provisions and trips also show what they hold, since bills are paid from it.
  const saving = category.groupId === 'provisions' || category.groupId === 'events' || category.groupId === 'savings';
  const spent = -m.activity;
  const gap = spent - m.assigned;
  const over = !saving && spent > 0 && gap > 0;
  const used = m.assigned > 0 ? Math.min(100, Math.max(0, Math.round((spent / m.assigned) * 100))) : spent > 0 ? 100 : 0;
  return (
    <li>
      <button type="button" className="row-button" onClick={onEdit} aria-label={t('budget.editAssigned', { name: category.name })}>
        <span className="row-main">
          <span className="row-title">
            {category.name}
            {m.overrideId && <span className="badge">{t('budget.overrideBadge')}</span>}
          </span>
          <span className="row-sub">
            {saving ? (
              <>
                {t('budget.holds')} <Money cents={m.available} />
                {spent !== 0 && (
                  <>
                    {' · '}
                    {t('budget.paid')} <Money cents={spent} />
                  </>
                )}
              </>
            ) : spent !== 0 ? (
              <>
                {t('budget.spent')} <Money cents={spent} />
                {' · '}
                <span className={over ? 'gap-over' : 'gap-under'}>{gap > 0 ? t('budget.overBy', { amount: formatMoney(gap) }) : gap < 0 ? t('budget.underBy', { amount: formatMoney(-gap) }) : t('budget.onPlan')}</span>
              </>
            ) : (
              t('budget.nothingYet')
            )}
          </span>
          {!saving && (
            <span className={`row-bar ${over ? 'row-bar-over' : ''}`} aria-hidden="true">
              <span style={{ width: `${over ? 100 : used}%` }} />
            </span>
          )}
        </span>
        <span className="row-end">
          <Money cents={m.assigned} className="row-amount" />
          <span className="row-end-label">{saving ? t('budget.setAsideShort') : t('budget.plannedShort')}</span>
        </span>
      </button>
    </li>
  );
}

function AssignDialog({ category, month, m, onClose, onPlan }: { category: Category; month: MonthKey; m: CategoryMonth; onClose: () => void; onPlan: () => void }) {
  // A transaction opened from the list replaces this dialog until it closes (D-85).
  const [opened, setOpened] = useState<Transaction | null>(null);
  const [reviewing, setReviewing] = useState(false);
  if (opened) return <TransactionDialog tx={opened} onClose={() => setOpened(null)} />;
  if (reviewing) return <LineReviewDialog category={category} onClose={onClose} />;
  return <AssignForm category={category} month={month} m={m} onClose={onClose} onPlan={onPlan} onOpen={setOpened} onReview={() => setReviewing(true)} />;
}

function AssignForm({ category, month, m, onClose, onPlan, onOpen, onReview }: { category: Category; month: MonthKey; m: CategoryMonth; onClose: () => void; onPlan: () => void; onOpen: (tx: Transaction) => void; onReview: () => void }) {
  const vault = useVault();
  const notify = useToast();
  const amount = useMoneyInput(m.assigned);
  const existingNote = vault.list('budgetOverrides').find((o) => o.id === m.overrideId)?.note ?? '';
  const [note, setNote] = useState(existingNote);
  const [busy, setBusy] = useState(false);
  const cents = amount.cents;
  const invalid = cents === null || cents < 0;
  const provision = useStore('provisions').find((p) => p.categoryId === category.id);
  // Free savings fill this category on their own (D-75); a typed amount replaces that for the month.
  const auto = useBudgetInput().availableTargets?.get(category.id)?.has(month) && !m.overrideId;

  const run = async (fn: () => Promise<void>, message: string) => {
    setBusy(true);
    try {
      await fn();
      notify(message);
      onClose();
    } catch {
      notify(t('common.unexpectedError'), 'error');
      setBusy(false);
    }
  };

  const submitOverride = (e: FormEvent) => {
    e.preventDefault();
    if (invalid) return;
    void run(() => setOverride(vault, category.id, month, cents, note.trim()), t('budget.savedOverride', { name: category.name, month: monthName(month) }));
  };

  return (
    <Dialog open title={t('budget.assignTitle', { name: category.name, month: monthName(month) })} onClose={onClose}>
      {auto && <p className="notice">{t('budget.autoFree')}</p>}
      <form onSubmit={submitOverride} noValidate>
        <LineStatement category={category} month={month} m={m} note={existingNote} />
        {provision && <ProvisionHeld provision={provision} month={month} m={m} onDone={onClose} />}
        <p className="hint">{t('budget.defaultIs')} <Money cents={m.defaultAmount} /> · {t('categories.rollover')}: {rolloverLabel(category.rolloverMode)}</p>
        <MoneyField label={t('budget.amountFor', { month: monthName(month) })} state={amount} error={cents !== null && cents < 0 ? t('budget.negativeAssign') : undefined} autoFocus />
        <TextField label={t('budget.note')} value={note} onChange={(e) => setNote(e.target.value)} hint={t('budget.noteHint')} />
        <div className="stack">
          <button className="button button-primary" disabled={busy || invalid}>
            {t('budget.saveThisMonth')}
          </button>
          <button
            type="button"
            className="button"
            disabled={busy || invalid}
            onClick={() => void run(() => setDefaultFrom(vault, category.id, cents!, month), t('budget.savedDefault', { name: category.name, month: monthName(month) }))}
          >
            {t('budget.saveDefaultFrom', { month: monthName(month) })}
          </button>
          {m.overrideId && (
            <button type="button" className="button button-quiet" disabled={busy} onClick={() => void run(() => resetOverride(vault, m.overrideId!), t('budget.resetDone'))}>
              {t('budget.resetToDefault')}
            </button>
          )}
          {category.groupId !== 'provisions' && category.groupId !== 'events' && !auto && (
            <button type="button" className="button button-quiet" disabled={busy} onClick={onPlan}>
              {t('budget.planAhead')}
            </button>
          )}
          {reviewable(category) && (
            <button type="button" className="button button-quiet" disabled={busy} onClick={onReview}>
              ✦ {t('review.button')}
            </button>
          )}
        </div>
      </form>
      <CategoryTransactions categoryId={category.id} month={month} onOpen={onOpen} />
    </Dialog>
  );
}

/**
 * A line's money in one month, entry by entry (D-102): carried in, set aside
 * (the budget, which is not a bank transaction, so it is written out here),
 * covers given or lent, spent, and what is left. For a provision, what moved
 * into the provisions account that month too.
 */
function LineStatement({ category, month, m, note }: { category: Category; month: MonthKey; m: CategoryMonth; note: string }) {
  const settings = useSettings();
  const categories = useStore('categories');
  const accounts = useStore('accounts');
  const transactions = useStore('transactions');
  const allocations = useStore('allocations');
  const overrides = useStore('budgetOverrides');
  const holds = category.groupId === 'provisions' || category.groupId === 'events';
  const name = (id: string) => categories.find((c) => c.id === id)?.name ?? '?';
  const accountName = (id: string) => accounts.find((a) => a.id === id)?.name ?? '?';
  const covers = (settings.covers ?? []).filter((c) => c.month === month && (c.categoryId === category.id || c.fromCategoryId === category.id));
  const override = overrides.find((o) => o.id === m.overrideId);
  const pot = settings.provisionsAccountId;
  const moved = useMemo(() => {
    if (!holds || !pot) return null;
    const rows = transferRows({ accounts, transactions, allocations }, month, month).filter((r) => r.month === month);
    return { in: rows.filter((r) => r.to === pot).reduce((s, r) => s + r.amount, 0), out: rows.filter((r) => r.from === pot).reduce((s, r) => s + r.amount, 0) };
  }, [holds, pot, accounts, transactions, allocations, month]);
  return (
    <section aria-label={t('budget.statement', { month: monthName(month) })}>
      <h3 className="plan-h">{t('budget.statement', { month: monthName(month) })}</h3>
      <ul className="plain-list facts">
        {m.carryIn !== 0 && <li className="split-row"><span>{t('budget.carryIn')}</span><Money cents={m.carryIn} plusSign /></li>}
        <li className="split-row">
          <span>
            {holds ? t('budget.setAsideIn', { month: monthName(month) }) : t('budget.budgetedIn', { month: monthName(month) })}
            <br />
            <span className="muted">
              {override ? t('budget.changedOn', { date: formatDate(override.updatedAt.slice(0, 10)) }) + (note ? ` · ${note}` : '') : t('budget.usualAmount')}
              {' · '}
              {t('budget.fromUnplanned')}
            </span>
          </span>
          <Money cents={m.assigned} plusSign />
        </li>
        {covers.map((c) => (
          <li key={c.id} className="split-row">
            <span>
              {c.categoryId === category.id ? t('budget.coverIn') : t('budget.coverOut', { name: name(c.categoryId) })}
              <br />
              <span className="muted">
                {formatDate(c.at.slice(0, 10))} · {c.categoryId === category.id ? (c.fromCategoryId ? t('cover.fromLine', { name: name(c.fromCategoryId) }) : c.fromAccountId ? t('cover.fromAccount', { name: accountName(c.fromAccountId) }) : t('cover.fromReady')) : ''}
              </span>
            </span>
            <Money cents={c.categoryId === category.id ? c.amount : -c.amount} plusSign />
          </li>
        ))}
        <li className="split-row"><span>{category.isIncome ? t('budget.received') : t('budget.spentIn')}</span><Money cents={m.activity} plusSign /></li>
        <li className="split-row"><strong>{t('budget.leftAtEnd')}</strong><strong><Money cents={m.available} /></strong></li>
      </ul>
      {moved && (
        <p className="hint">
          {t('budget.potMoves', { account: accountName(pot!), in: formatMoney(moved.in), out: formatMoney(moved.out) })}
        </p>
      )}
    </section>
  );
}

/**
 * Tell a provision what it already holds (D-110): the monthly set-aside from
 * next month to the bill is worked out again from there.
 */
function ProvisionHeld({ provision, month, m, onDone }: { provision: Provision; month: MonthKey; m: CategoryMonth; onDone: () => void }) {
  const vault = useVault();
  const notify = useToast();
  const holds = m.carryIn + m.assigned + m.covered;
  const held = useMoneyInput(holds);
  const [busy, setBusy] = useState(false);
  const plan = held.cents !== null && held.cents >= 0 ? heldPlan(provision, held.cents, m.carryIn, month) : null;
  return (
    <details className="card provision-held">
      <summary>{t('budget.heldTitle', { amount: formatMoney(holds) })}</summary>
      <p className="hint">{t('budget.heldHint')}</p>
      <MoneyField label={t('budget.heldLabel', { month: monthName(month) })} state={held} />
      {plan && (
        <p className="hint">
          {plan.monthsLeft > 0
            ? t('budget.heldPreview', { due: formatMoney(plan.amountDue), date: formatDate(plan.due), monthly: formatMoney(plan.monthly), n: plan.monthsLeft, from: monthName(addMonths(month, 1)) })
            : t('budget.heldDueNow', { due: formatMoney(plan.amountDue), date: formatDate(plan.due) })}
          {plan.thisMonth !== m.assigned && ` ${t('budget.heldThisMonth', { month: monthName(month), amount: formatMoney(plan.thisMonth) })}`}
        </p>
      )}
      <button
        type="button"
        className="button button-block"
        disabled={busy || !plan}
        onClick={async () => {
          setBusy(true);
          await setProvisionHeld(vault, provision, held.cents!, m.carryIn, month);
          notify(t('budget.heldDone', { name: provision.name, monthly: formatMoney(plan!.monthly) }));
          onDone();
        }}
      >
        {t('budget.heldApply')}
      </button>
    </details>
  );
}

/** Budget order (D-76): income first, then fixed, variable, provisions; the rest after. */
// Savings are not a monthly expense: they get their own section below (D-120).
const BUDGET_ORDER: readonly CategoryGroup[] = ['fixed', 'variable', 'provisions', 'events', 'investments'];

/** Income on top: what each income line is expected to bring this month and what came in (D-76). */
function IncomeSection({ month, budget, onPlan }: { month: MonthKey; budget: BudgetMonth; onPlan: (c: Category) => void }) {
  const categories = useStore('categories');
  const [showIncome, setShowIncome] = useState(false);
  const defaults = useStore('budgetDefaults');
  const overrides = useStore('budgetOverrides');
  const income = categories.filter((c) => c.isIncome && !c.archivedAt).sort((a, b) => a.sortOrder - b.sortOrder);
  const expected = (id: string) => overrides.find((o) => o.categoryId === id && o.month === month)?.amount ?? defaultFor(defaults, id, month)?.monthlyAmount ?? 0;
  return (
    <section className="group kind-income" aria-labelledby="income-h">
      <div className="group-head">
        <h2 id="income-h">{t('budget.incomeTitle')}</h2>
        <button type="button" className="link-button muted" onClick={() => setShowIncome(true)}>
          {t('budget.received')} <Money cents={budget.income} /> ›
        </button>
      </div>
      {income.length > 0 && (
        <ul className="rows">
          {income.map((c) => {
            const got = budget.incomeByCategory.get(c.id) ?? 0;
            const exp = expected(c.id);
            const special = overrides.some((o) => o.categoryId === c.id && o.month === month);
            return (
              <li key={c.id}>
                <button type="button" className="row-button" onClick={() => onPlan(c)} aria-label={t('budget.planIncome', { name: c.name })}>
                  <span className="row-main">
                    <span className="row-title">
                      {c.name}
                      {special && <span className="badge">{t('budget.overrideBadge')}</span>}
                    </span>
                    <span className="row-sub">
                      {t('budget.expected')} <Money cents={exp} />
                      {c.nextMonthFromDay ? <> · {t('budget.forNextShort')}</> : null}
                    </span>
                    <span className="row-bar" aria-hidden="true"><span style={{ width: `${exp > 0 ? Math.min(100, Math.round((got / exp) * 100)) : got > 0 ? 100 : 0}%` }} /></span>
                  </span>
                  <span className="row-end"><Money cents={got} className="row-amount" /></span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <ul className="plain-list facts income-facts">
        {budget.heldForNextMonth !== 0 && (
          <li className="split-row"><span>{t('budget.heldForNext')}</span><Money cents={budget.heldForNextMonth} /></li>
        )}
        <li className="split-row"><span>{t('budget.assignedThisMonth')}</span><Money cents={-budget.assignedTotal} /></li>
        {budget.returnedFromLastMonth !== 0 && (
          <li className="split-row"><span>{t('budget.returned')}</span><Money cents={budget.returnedFromLastMonth} plusSign /></li>
        )}
        {budget.overspentLastMonth !== 0 && (
          <li className="split-row"><span>{t('budget.overspentLast')}</span><Money cents={budget.overspentLastMonth} /></li>
        )}
        {budget.uncategorised !== 0 && (
          <li className="split-row">
            <span>{t('budget.uncategorised')} <a href={href('inbox')}>{t('budget.review')}</a></span>
            <Money cents={budget.uncategorised} />
          </li>
        )}
      </ul>
      {showIncome && <IncomeMonthDialog month={month} total={budget.income} onClose={() => setShowIncome(false)} />}
    </section>
  );
}

/**
 * Optional month-by-month plan for one budget line (D-77). By default every
 * month has the usual amount; change any month (a 13th-month salary, the
 * insurance in March) and only that month gets its own amount.
 */
function MonthPlanDialog({ category, month, onClose }: { category: Category; month: MonthKey; onClose: () => void }) {
  const [opened, setOpened] = useState<Transaction | null>(null);
  if (opened) return <TransactionDialog tx={opened} onClose={() => setOpened(null)} />;
  return <MonthPlanForm category={category} month={month} onClose={onClose} onOpen={setOpened} />;
}

function MonthPlanForm({ category, month, onClose, onOpen }: { category: Category; month: MonthKey; onClose: () => void; onOpen: (tx: Transaction) => void }) {
  const vault = useVault();
  const notify = useToast();
  const settings = useSettings();
  const defaults = useStore('budgetDefaults');
  const overrides = useStore('budgetOverrides');
  const [year, setYear] = useState(Number(month.slice(0, 4)));
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`).filter((m) => compareMonths(m, settings.budgetStartMonth) >= 0);
  const usual = (m: MonthKey) => defaultFor(defaults, category.id, m)?.monthlyAmount ?? 0;
  const initial = (m: MonthKey) => overrides.find((o) => o.categoryId === category.id && o.month === m)?.amount ?? usual(m);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [all, setAll] = useState('');
  const [busy, setBusy] = useState(false);
  const textOf = (m: MonthKey) => texts[m] ?? formatMoneyInput(initial(m));
  const cents = (m: MonthKey) => parseMoney(textOf(m));
  const invalid = months.some((m) => {
    const c = cents(m);
    return c === null || c < 0;
  });
  const total = months.reduce((s, m) => s + Math.max(0, cents(m) ?? 0), 0);

  async function save() {
    if (invalid) return;
    setBusy(true);
    try {
      const amounts = months.map((m) => cents(m)!);
      // The same every month: that is the usual amount from the first month on, not twelve exceptions.
      if (amounts.every((a) => a === amounts[0]) && amounts[0] !== usual(months[0]!)) await setDefaultFrom(vault, category.id, amounts[0]!, months[0]!);
      const n = await saveMonthPlan(vault, category.id, new Map(months.map((m, i) => [m, amounts[i]!])));
      notify(n === 1 ? t('budget.planSavedOne', { name: category.name }) : n ? t('budget.planSaved', { name: category.name, n }) : t('budget.planSame', { name: category.name }));
      onClose();
    } catch {
      notify(t('common.unexpectedError'), 'error');
      setBusy(false);
    }
  }

  return (
    <Dialog open title={t('budget.planTitle', { name: category.name })} onClose={onClose}>
      {category.isIncome && <CategoryTransactions categoryId={category.id} month={month} onOpen={onOpen} />}
      <ChangesAhead category={category} />
      <h3 className="plan-h">{t('budget.byMonthTitle')}</h3>
      <p className="hint">{category.isIncome ? t('budget.planIncomeHint') : t('budget.planHint')}</p>
      <div className="row plan-year">
        <button type="button" className="button button-quiet button-small" aria-label={t('budget.prevYear')} onClick={() => { setTexts({}); setYear(year - 1); }}>‹</button>
        <strong>{year}</strong>
        <button type="button" className="button button-quiet button-small" aria-label={t('budget.nextYear')} onClick={() => { setTexts({}); setYear(year + 1); }}>›</button>
      </div>
      <div className="plan-all">
        <input inputMode="decimal" placeholder={t('budget.sameEveryMonth')} aria-label={t('budget.sameEveryMonth')} value={all} onChange={(e) => setAll(e.target.value)} />
        <button
          type="button"
          className="button button-small"
          disabled={parseMoney(all) === null}
          onClick={() => setTexts(Object.fromEntries(months.map((m) => [m, all])))}
        >
          {t('budget.applyAllMonths')}
        </button>
      </div>
      <ul className="plain-list plan-months">
        {months.map((m) => {
          const c = cents(m);
          const differs = c !== null && c !== usual(m);
          return (
            <li key={m} className={differs ? 'plan-differs' : undefined}>
              <label htmlFor={`pm-${m}`}>{monthName(m)}</label>
              <input
                id={`pm-${m}`}
                inputMode="decimal"
                value={textOf(m)}
                aria-invalid={c === null || (c ?? 0) < 0}
                onChange={(e) => setTexts({ ...texts, [m]: e.target.value })}
              />
            </li>
          );
        })}
      </ul>
      <p className="split-row"><span>{t('budget.planTotal', { year })}</span><strong><Money cents={total} /></strong></p>
      <div className="row">
        <button type="button" className="button button-primary" disabled={busy || invalid || months.length === 0} onClick={() => void save()}>{t('common.save')}</button>
        <button type="button" className="button button-quiet" onClick={onClose}>{t('common.cancel')}</button>
      </div>
    </Dialog>
  );
}

/**
 * Changes ahead for one budget line (D-78): from a month on its usual amount
 * becomes another, or it stops (a loan paid off, a raise, a subscription
 * cancelled). The budget and the forecast follow from that month.
 */
function ChangesAhead({ category }: { category: Category }) {
  const vault = useVault();
  const notify = useToast();
  const categories = useStore('categories');
  const defaults = useStore('budgetDefaults');
  const now = currentMonth();
  const changes = futureChanges(categories, defaults, now).filter((c) => c.categoryId === category.id);
  const months = Array.from({ length: 36 }, (_, i) => addMonths(now, i + 1));
  const [from, setFrom] = useState(months[0]!);
  const [stops, setStops] = useState(false);
  const amount = useMoneyInput();
  const usualNow = defaultFor(defaults, category.id, now)?.monthlyAmount ?? 0;
  const value = stops ? 0 : amount.cents;
  const valid = value !== null && value >= 0 && (stops || amount.text.trim() !== '');

  async function add() {
    if (!valid) return;
    await setDefaultFrom(vault, category.id, value!, from);
    notify(stops ? t('budget.changeStops', { name: category.name, month: monthName(from) }) : t('budget.changeSaved', { name: category.name, month: monthName(from) }));
    amount.setText('');
    setStops(false);
  }

  return (
    <section className="changes-ahead" aria-labelledby="ca-h">
      <h3 id="ca-h" className="plan-h">{t('budget.changesAhead')}</h3>
      <p className="hint">{t('budget.usualNow', { amount: formatMoney(usualNow) })}</p>
      {changes.length > 0 && (
        <ul className="plain-list move-list">
          {changes.map((c) => (
            <li key={c.defaultId} className="split-row">
              <span>
                {t('budget.fromMonth', { month: monthName(c.month) })}: {c.after === 0 ? <strong>{t('budget.stops')}</strong> : <Money cents={c.after} />}
                <span className="muted"> ({t('budget.wasAmount', { amount: formatMoney(c.before) })})</span>
              </span>
              <button type="button" className="link-button" aria-label={t('common.delete')} onClick={() => void removeDefault(vault, c.defaultId)}>✕</button>
            </li>
          ))}
        </ul>
      )}
      <div className="change-form">
        <label>
          <span>{t('budget.fromLabel')}</span>
          <select value={from} onChange={(e) => setFrom(e.target.value)}>
            {months.map((m) => <option key={m} value={m}>{monthName(m)}</option>)}
          </select>
        </label>
        <label>
          <span>{t('budget.newAmount')}</span>
          <input inputMode="decimal" placeholder="0,00" disabled={stops} value={stops ? '' : amount.text} onChange={(e) => amount.setText(e.target.value)} />
        </label>
        <label className="check check-inline">
          <input type="checkbox" checked={stops} onChange={(e) => setStops(e.target.checked)} />
          {category.isIncome ? t('budget.incomeStops') : t('budget.lineStops')}
        </label>
        <button type="button" className="button button-small" disabled={!valid} onClick={() => void add()}>{t('budget.addChange')}</button>
      </div>
    </section>
  );
}

/** Every income transaction counted in a month, line by line (D-91). */
function IncomeMonthDialog({ month, total, onClose }: { month: MonthKey; total: number; onClose: () => void }) {
  const categories = useStore('categories');
  const [open, setOpen] = useState<Transaction | null>(null);
  if (open) return <TransactionDialog tx={open} onClose={() => setOpen(null)} />;
  const lines = categories.filter((c) => c.isIncome).sort((a, b) => a.sortOrder - b.sortOrder);
  return (
    <Dialog open title={t('budget.incomeIn', { month: monthName(month) })} onClose={onClose} wide>
      <p className="split-row"><span className="muted">{t('budget.received')}</span><strong><Money cents={total} /></strong></p>
      {lines.map((c) => <CategoryTransactions key={c.id} categoryId={c.id} month={month} onOpen={setOpen} title={c.name} />)}
      <p className="hint">{t('budget.incomeHow')}</p>
      <div className="row"><button type="button" className="button button-quiet" onClick={onClose}>{t('common.close')}</button></div>
    </Dialog>
  );
}

/**
 * Savings, apart from the monthly expenses (D-120): nothing to plan. Whatever
 * the lines above do not use or set aside goes to the savings line: what the
 * plan leaves this month, what statements added, and what it holds. Other
 * savings lines, if any, are listed under it with what they hold.
 */
function SavingsSection({ month, budget, onEdit }: { month: MonthKey; budget: BudgetMonth; onEdit: (c: Category) => void }) {
  const input = useBudgetInput();
  const categories = useStore('categories');
  const savings = categories.filter((c) => c.groupId === 'savings' && !c.isIncome && !c.archivedAt).sort((a, b) => a.sortOrder - b.sortOrder);
  const line = savings.find((c) => c.id === input.residualCategoryId);
  const others = savings.filter((c) => c !== line);
  const plan = useMemo(
    () => monthCashPlan(input, month, 'plan', (id) => budget.categories.get(id)?.assigned, (id) => budget.incomeByCategory.get(id) ?? 0, currentMonth()),
    [input, month, budget],
  );
  if (!line && others.length === 0) return null;
  // The net cash flow is what is left for all savings; other savings lines (a pension plan) take their part first.
  const toOthers = others.reduce((sum, c) => sum + Math.max(0, budget.categories.get(c.id)?.assigned ?? 0), 0);
  const m = line ? budget.categories.get(line.id) : undefined;
  const now = currentMonth();
  const seen = compareMonths(month, now) <= 0;
  return (
    <section className="group kind-savings savings-section" aria-labelledby="g-savings">
      <div className="group-head">
        <h2 id="g-savings">{groupLabel('savings')}</h2>
      </div>
      {line && m && (
        <div className="card savings-card">
          <p className="savings-name">{line.name}</p>
          <p className="hint">{t('savings.how')}</p>
          <ul className="plain-list facts">
            <li className="split-row"><span>{t('savings.planned', { month: monthName(month) })}</span><strong><Money cents={plan.net - toOthers} plusSign /></strong></li>
            {toOthers > 0 && <li className="hint savings-note">{t('savings.afterOthers', { amount: formatMoney(toOthers), names: others.map((c) => c.name).join(', ') })}</li>}
            {seen && (
              <li className="split-row">
                <span>{month === now ? t('savings.addedSoFar') : t('savings.added', { month: monthName(month) })}</span>
                <Money cents={m.assigned + m.covered} plusSign />
              </li>
            )}
            {m.activity !== 0 && <li className="split-row"><span>{t('savings.used')}</span><Money cents={m.activity} plusSign /></li>}
            {seen && (
              <li className="split-row savings-total">
                <strong>{month === now ? t('savings.holdsNow') : t('savings.holdsEnd', { month: monthName(month) })}</strong>
                <strong><Money cents={m.available} /></strong>
              </li>
            )}
          </ul>
          {seen && month === now && <p className="hint">{t('savings.soFarHint')}</p>}
        </div>
      )}
      {others.length > 0 && (
        <ul className="rows">
          {others.map((c) => <BudgetRow key={c.id} category={c} m={budget.categories.get(c.id)!} onEdit={() => onEdit(c)} />)}
        </ul>
      )}
    </section>
  );
}
