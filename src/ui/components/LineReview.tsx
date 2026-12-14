import { useMemo, useState, type FormEvent } from 'react';
import { defaultFor } from '../../domain/budget';
import { addMonths, compareMonths, currentMonth } from '../../domain/dates';
import { formatMoney, formatMoneyInput, parseMoney } from '../../domain/money';
import { plannedAfter, readReview, REVIEW_AHEAD, REVIEW_SCHEMA, reviewChanges, reviewData, reviewOpening, reviewSystemPrompt, type ReviewProposal } from '../../domain/review';
import type { Category, Cents, MonthKey } from '../../domain/types';
import { ClaudeError, structuredChat, type ChatMessage } from '../../infra/claude';
import { monthName, t, type MessageKey } from '../../i18n';
import { applyLineReview } from '../actions';
import { useSettings, useStore, useVault } from '../hooks';
import { householdNames } from '../learnActions';
import { href } from '../router';
import { Dialog } from './Dialog';
import { Money } from './Money';
import { useToast } from './Toast';

/** A line that has a monthly spending plan Claude can review (D-119). */
export function reviewable(c: Category): boolean {
  return !c.isIncome && !c.archivedAt && (c.groupId === 'fixed' || c.groupId === 'variable');
}

interface Draft {
  monthly: string;
  from: MonthKey;
  exceptions: { month: MonthKey; amount: string; reason: string }[];
}

const toDraft = (p: ReviewProposal): Draft => ({
  monthly: formatMoneyInput(p.monthly),
  from: p.from,
  exceptions: p.exceptions.map((e) => ({ month: e.month, amount: formatMoneyInput(e.amount), reason: e.reason })),
});

/**
 * Review a spending line with Claude (D-119): Claude reads what was really
 * spent against the plan and proposes a new one. The proposal is shown as an
 * editable plan with its effect on the next 12 months; it can be applied as
 * is, edited, or sent back to Claude with a request. Applying can be undone.
 */
export function LineReviewDialog({ category, onClose }: { category: Category; onClose: () => void }) {
  const vault = useVault();
  const notify = useToast();
  const settings = useSettings();
  const transactions = useStore('transactions');
  const allocations = useStore('allocations');
  const defaults = useStore('budgetDefaults');
  const overrides = useStore('budgetOverrides');
  const enabled = !!settings.ai?.enabled && !!settings.ai.apiKey;
  const now = currentMonth();
  const names = useMemo(() => householdNames(vault), [vault]);

  const plannedIn = (m: MonthKey): Cents | undefined => {
    if (compareMonths(m, settings.budgetStartMonth) < 0) return undefined;
    return overrides.find((o) => o.categoryId === category.id && o.month === m)?.amount ?? defaultFor(defaults, category.id, m)?.monthlyAmount ?? 0;
  };
  const data = useMemo(
    () => reviewData({ category, current: now, usualNow: defaultFor(defaults, category.id, now)?.monthlyAmount ?? 0, plannedIn, transactions, allocations, names }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [category, now, defaults, overrides, transactions, allocations, names],
  );

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [proposal, setProposal] = useState<ReviewProposal | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [last, setLast] = useState<ChatMessage[]>([]);
  const [ask, setAsk] = useState('');
  const [adding, setAdding] = useState('');

  async function send(history: ChatMessage[]) {
    setLast(history);
    setBusy(true);
    setError('');
    try {
      const { raw, text } = await structuredChat(settings.ai!.apiKey, reviewSystemPrompt(), history, REVIEW_SCHEMA as unknown as Record<string, unknown>);
      const p = readReview(raw, now);
      if (!p) throw new ClaudeError('invalid');
      setMessages([...history, { role: 'assistant', content: text }]);
      setProposal(p);
      setDraft(toDraft(p));
      setAsk('');
    } catch (e) {
      setError(e instanceof ClaudeError ? t(`learn.err.${e.code}` as MessageKey) : t('common.unexpectedError'));
    } finally {
      setBusy(false);
    }
  }

  const start = () => void send([{ role: 'user', content: reviewOpening(data) }]);
  const requestChange = (e: FormEvent) => {
    e.preventDefault();
    if (!ask.trim() || busy) return;
    // Claude revises from its last proposal and the household's own edits, if any.
    const edited = draft && proposal && JSON.stringify(toDraft(proposal)) !== JSON.stringify(draft) ? `\n(I had edited it to: usual ${draft.monthly} EUR from ${draft.from}${draft.exceptions.length ? `; ${draft.exceptions.map((x) => `${x.month} ${x.amount} EUR`).join(', ')}` : ''}.)` : '';
    void send([...messages, { role: 'user', content: ask.trim() + edited }]);
  };

  // The edited plan, checked.
  const parsed = useMemo(() => {
    if (!draft) return null;
    const monthly = parseMoney(draft.monthly);
    const exceptions = draft.exceptions.map((x) => ({ month: x.month, amount: parseMoney(x.amount), reason: x.reason }));
    if (monthly === null || monthly < 0 || exceptions.some((x) => x.amount === null || x.amount < 0)) return null;
    return { monthly, from: draft.from, exceptions: exceptions as { month: MonthKey; amount: Cents; reason: string }[] };
  }, [draft]);
  const changes = useMemo(() => (parsed ? reviewChanges(defaults, overrides, category.id, parsed, '', () => ({ id: '_', createdAt: '', updatedAt: '', source: 'manual' })) : null), [parsed, defaults, overrides, category.id]);
  const ahead = Array.from({ length: 12 }, (_, i) => addMonths(now, i));
  const rows = ahead.map((m) => ({ month: m, before: plannedIn(m) ?? 0, after: changes ? plannedAfter(defaults, overrides, category.id, changes, m) : (plannedIn(m) ?? 0) }));
  const totalBefore = rows.reduce((s, r) => s + r.before, 0);
  const totalAfter = rows.reduce((s, r) => s + r.after, 0);
  const nothingChanges = rows.every((r) => r.before === r.after) && !!changes && changes.put.defaults.length === 0 && changes.put.overrides.length === 0 && changes.remove.overrides.length === 0;
  const window = Array.from({ length: REVIEW_AHEAD }, (_, i) => addMonths(now, i));
  const dropped = changes?.remove.overrides.length ?? 0;

  const spentMonths = data.history.filter((h) => compareMonths(h.month, now) < 0);
  const avg = spentMonths.length ? Math.round(spentMonths.reduce((s, h) => s + h.spent, 0) / spentMonths.length) : 0;

  async function apply() {
    if (!parsed) return;
    setBusy(true);
    try {
      const undo = await applyLineReview(vault, category.id, parsed);
      notify(t('review.applied', { name: category.name }), 'ok', { label: t('inbox.undo'), run: () => void undo().then(() => notify(t('inbox.undone'))) });
      onClose();
    } catch {
      notify(t('common.unexpectedError'), 'error');
      setBusy(false);
    }
  }

  const set = (patch: Partial<Draft>) => draft && setDraft({ ...draft, ...patch });
  const setException = (i: number, patch: Partial<Draft['exceptions'][number]>) =>
    draft && setDraft({ ...draft, exceptions: draft.exceptions.map((x, j) => (j === i ? { ...x, ...patch } : x)) });

  return (
    <Dialog open title={t('review.title', { name: category.name })} onClose={onClose} wide>
      {!enabled ? (
        <p className="notice">
          {t('askClaude.off')} <a href={href('settings', { section: 'learning' })} onClick={onClose}>{t('askClaude.turnOn')}</a>
        </p>
      ) : !proposal ? (
        <>
          <p>{t('review.intro')}</p>
          <ul className="plain-list facts">
            <li className="split-row"><span>{t('review.months')}</span><strong>{spentMonths.length}</strong></li>
            <li className="split-row"><span>{t('review.avgSpent')}</span><strong><Money cents={avg} /></strong></li>
            <li className="split-row"><span>{t('review.usualNow')}</span><strong><Money cents={data.usualNow} /></strong></li>
            <li className="split-row"><span>{t('review.payments')}</span><strong>{data.payments.length}</strong></li>
          </ul>
          <p className="hint">{t('review.privacy')}</p>
          {spentMonths.length < 3 && <p className="notice">{t('review.fewMonths')}</p>}
          {error && <p className="error" role="alert">⚠ {error}</p>}
          <button type="button" className="button button-primary button-block" disabled={busy} onClick={start}>
            {busy ? t('review.reading', { n: spentMonths.length }) : t('review.start')}
          </button>
        </>
      ) : (
        <>
          <section className="review-read" aria-live="polite">
            {proposal.summary && <p>{proposal.summary}</p>}
            {proposal.observations.length > 0 && (
              <ul className="review-obs">
                {proposal.observations.map((o, i) => <li key={i}>{o}</li>)}
              </ul>
            )}
          </section>

          <h3 className="plan-h">{t('review.proposal')}</h3>
          {proposal.reasoning && <p className="hint">{proposal.reasoning}</p>}
          {draft && (
            <div className="review-edit">
              <label className="review-field">
                <span>{t('review.usual')}</span>
                <input inputMode="decimal" value={draft.monthly} aria-invalid={parseMoney(draft.monthly) === null} onChange={(e) => set({ monthly: e.target.value })} />
              </label>
              <label className="review-field">
                <span>{t('review.from')}</span>
                <select value={draft.from} onChange={(e) => set({ from: e.target.value })}>
                  {window.map((m) => <option key={m} value={m}>{monthName(m)}</option>)}
                </select>
              </label>
              <p className="review-sub">{draft.exceptions.length ? t('review.ownMonths') : t('review.noOwnMonths')}</p>
              {draft.exceptions.length > 0 && (
                <ul className="plain-list review-months">
                  {draft.exceptions.map((x, i) => (
                    <li key={x.month}>
                      <span className="review-m">
                        {monthName(x.month)}
                        {x.reason && <span className="muted">{x.reason}</span>}
                      </span>
                      <input inputMode="decimal" aria-label={monthName(x.month)} value={x.amount} aria-invalid={parseMoney(x.amount) === null} onChange={(e) => setException(i, { amount: e.target.value })} />
                      <button type="button" className="link-button" aria-label={t('common.delete')} onClick={() => set({ exceptions: draft.exceptions.filter((_, j) => j !== i) })}>✕</button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="row">
                <select aria-label={t('review.addMonth')} value={adding} onChange={(e) => setAdding(e.target.value)}>
                  <option value="">{t('review.addMonth')}</option>
                  {window.filter((m) => !draft.exceptions.some((x) => x.month === m)).map((m) => <option key={m} value={m}>{monthName(m)}</option>)}
                </select>
                <button
                  type="button"
                  className="button button-small"
                  disabled={!adding}
                  onClick={() => {
                    set({ exceptions: [...draft.exceptions, { month: adding, amount: draft.monthly, reason: '' }].sort((a, b) => compareMonths(a.month, b.month)) });
                    setAdding('');
                  }}
                >
                  {t('review.add')}
                </button>
              </div>
            </div>
          )}

          <h3 className="plan-h">{t('review.effect')}</h3>
          <table className="review-table">
            <thead>
              <tr><th scope="col">{t('review.month')}</th><th scope="col">{t('review.now')}</th><th scope="col">{t('review.proposed')}</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.month} className={r.before !== r.after ? 'review-changed' : undefined}>
                  <th scope="row">{monthName(r.month)}</th>
                  <td><Money cents={r.before} /></td>
                  <td><Money cents={r.after} /></td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">{t('review.total12')}</th>
                <td><Money cents={totalBefore} /></td>
                <td><Money cents={totalAfter} /></td>
              </tr>
            </tfoot>
          </table>
          <p className="hint">
            {totalAfter === totalBefore ? t('review.same12') : t(totalAfter > totalBefore ? 'review.more12' : 'review.less12', { amount: formatMoney(Math.abs(totalAfter - totalBefore)) })}
            {dropped > 0 && ` ${t('review.replaces', { n: dropped, month: monthName(draft!.from) })}`}
          </p>

          <form className="chat-reply" onSubmit={requestChange}>
            <input value={ask} onChange={(e) => setAsk(e.target.value)} placeholder={t('review.askChange')} aria-label={t('review.askChange')} disabled={busy} />
            <button className="button button-small" disabled={busy || !ask.trim()}>{busy ? t('askClaude.thinking') : t('askClaude.send')}</button>
          </form>
          {error && (
            <p className="error" role="alert">
              ⚠ {error}{' '}
              <button type="button" className="link-button" onClick={() => void send(last)}>{t('askClaude.retry')}</button>
            </p>
          )}

          <div className="stack">
            <button type="button" className="button button-primary" disabled={busy || !parsed || nothingChanges} onClick={() => void apply()}>
              {nothingChanges ? t('review.nothing') : t('review.apply')}
            </button>
            {proposal && draft && JSON.stringify(toDraft(proposal)) !== JSON.stringify(draft) && (
              <button type="button" className="button button-quiet" disabled={busy} onClick={() => setDraft(toDraft(proposal))}>{t('review.resetEdits')}</button>
            )}
            <button type="button" className="button button-quiet" onClick={onClose}>{t('common.cancel')}</button>
          </div>
        </>
      )}
    </Dialog>
  );
}

/** Insights: pick any spending line and review it with Claude (D-119). */
export function ReviewLineCard() {
  const categories = useStore('categories');
  const lines = categories.filter(reviewable).sort((a, b) => a.groupId.localeCompare(b.groupId) || a.sortOrder - b.sortOrder);
  const [picked, setPicked] = useState('');
  const [open, setOpen] = useState<Category | null>(null);
  if (lines.length === 0) return null;
  return (
    <section className="card review-card" aria-labelledby="review-h">
      <h2 id="review-h" className="card-title">✦ {t('review.cardTitle')}</h2>
      <p className="hint">{t('review.cardHint')}</p>
      <div className="row">
        <select aria-label={t('review.pick')} value={picked} onChange={(e) => setPicked(e.target.value)}>
          <option value="">{t('review.pick')}</option>
          {(['fixed', 'variable'] as const).map((g) => (
            <optgroup key={g} label={t(`group.${g}` as MessageKey)}>
              {lines.filter((c) => c.groupId === g).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </optgroup>
          ))}
        </select>
        <button type="button" className="button button-primary" disabled={!picked} onClick={() => setOpen(lines.find((c) => c.id === picked) ?? null)}>
          {t('review.button')}
        </button>
      </div>
      {open && <LineReviewDialog category={open} onClose={() => setOpen(null)} />}
    </section>
  );
}
