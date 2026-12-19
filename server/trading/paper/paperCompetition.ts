// @responsibility Run five independent forward portfolios with rule-specific exit learning.
import type { PaperAccountLedger, PaperCompetitionRow, PaperCompetitionView } from '../../../src/types/paperAccount.js';
import { paperAccountWeightPct } from '../../../src/types/paperAccount.js';
import type { PaperExitLearningState } from '../../../src/types/paperAdaptiveExit.js';
import type { PaperSnapshot } from '../../../src/types/paperExperiment.js';
import type { PaperStrategyLedger, PaperStrategyTrade } from '../../../src/types/paperStrategy.js';
import { signalRuleKey } from '../../../src/utils/paperTradeReview.js';
import { paperAccountPerformance } from '../../../src/utils/paperAccountPerformance.js';
import { addBusinessDaysFromKstDate } from '../krxHolidays.js';
import { isKrxTradingDay, toKstDateKey } from '../../calendar/krxTradingCalendar.js';
import { accountBalances, advancePaperAccount, buildPaperAccountView, createPaperAccount } from './paperAccount.js';
import { freezePaperExitPolicy, initializePaperExitResearch, selectPaperExitLearning } from './paperAdaptiveExit.js';
import { closeDecision } from './paperStrategyPolicy.js';
import { capturePaperTradeMeasurements } from './paperTradeMeasurements.js';
import { selectAccountPolicy } from './paperAccountSelection.js';

export const BOOKS = ['A', 'B', 'C', 'D', 'E'] as const;
type Book = typeof BOOKS[number];
const labels = { A: '기존 방식', B: '최근 성과', C: '손실 제한', D: '매수·매도 통합', E: '통합 + 보호' };
interface Portfolio {
  ledger: PaperAccountLedger; peak: number; resume: string | null; skips: number; reason: string | null;
  // Only learned positions need a separate observed path after the common signal closes.
  managed: Record<string, PaperStrategyTrade>;
  learned: Record<string, { date: string; profile: string }>;
}
interface DailyPlan {
  date: string; key: string | null; label: string | null; recent: number | null; learning: PaperExitLearningState | null;
}
export interface PaperCompetition {
  version: 1; sourceId: string; startedAt: string; lastSnapshotAt: string | null;
  plans: DailyPlan[]; books: Record<Book, Portfolio>;
}

export function startCompetition(source: PaperAccountLedger, at: string): PaperCompetition {
  const config = { initialCash: source.config.initialCash, maxPositionPct: paperAccountWeightPct(source, at), includeExploration: false };
  const books = {} as PaperCompetition['books'];
  for (const id of BOOKS) books[id] = {
    ledger: createPaperAccount({ ...config }, at, 'competition-' + id), peak: config.initialCash,
    resume: null, skips: 0, reason: null, managed: {}, learned: {},
  };
  return { version: 1, sourceId: source.id, startedAt: at, lastSnapshotAt: null, plans: [], books };
}

/** Use the exact formula vintage, bucket and horizon. The existing learner purges overlapping training outcomes. */
export function learnEntryExit(trades: PaperStrategyTrade[], key: string, asOf: string) {
  const matches = trades.filter(t => {
    const rule = (t.entryDecision.adaptiveEvidence ?? t.entryDecision.explorationEvidence)?.candidate.rule;
    return t.strategyVersion === 'adaptive-features-v1' && rule && signalRuleKey(rule) === key;
  });
  return selectPaperExitLearning(matches, asOf);
}

function planForDay(state: PaperCompetition, strategy: PaperStrategyLedger, snapshot: PaperSnapshot) {
  const latest = state.plans.at(-1);
  if (latest?.date === snapshot.tradingDate) return latest;
  if (snapshot.quoteOnly || !snapshot.marketOpen) return;
  // Same validated entry competition and same sizing for all accounts. Never rank with tomorrow's data.
  const selection = selectAccountPolicy(state.books.A.ledger, strategy.adaptive, snapshot);
  if (!selection) return;
  const key = selection.selectedRuleKey;
  const candidate = strategy.adaptive?.candidates.find(c => c.active && signalRuleKey(c.rule) === key);
  const recent = candidate?.validation.recentFiveNetPct;
  const plan: DailyPlan = { date: snapshot.tradingDate, key, label: selection.candidates[0]?.label ?? null,
    recent: recent !== undefined && Number.isFinite(recent) ? recent : null,
    learning: key ? learnEntryExit(strategy.trades, key, snapshot.asOf) : null };
  state.plans.push(plan);
  return plan;
}

/** Mirrors the research brake: realized equity, five KRX sessions, no forced sells or reset of lifetime drawdown. */
function entryReason(book: Portfolio, id: Book, settled: PaperAccountLedger, date: string, plan?: DailyPlan) {
  if (id === 'C' || id === 'E') {
    const equity = settled.config.initialCash + accountBalances(settled).realizedPnl;
    if (book.resume && date >= book.resume) { book.resume = null; book.peak = equity; }
    book.peak = Math.max(book.peak, equity);
    if (!book.resume && book.peak > 0 && equity <= book.peak * 0.93) book.resume = addBusinessDaysFromKstDate(date, 5);
    if (book.resume) return '실현 손실 제한 · ' + book.resume + ' 재개';
  }
  if ((id === 'B' || id === 'E') && plan?.key) {
    if (plan.recent === null) return '최근 검증 5일 자료 대기';
    if (plan.recent < 0) return '최근 검증 5일 순수익률 음수';
  }
  return null;
}

export function advanceCompetition(previous: PaperCompetition, source: PaperAccountLedger,
  strategy: PaperStrategyLedger, snapshot: PaperSnapshot): PaperCompetition {
  if (previous.sourceId !== source.id) throw new Error('비교 기준 계좌 불일치');
  const now = Date.parse(snapshot.asOf);
  if (!Number.isFinite(now) || toKstDateKey(snapshot.asOf) !== snapshot.tradingDate) throw new Error('비교 관측 시각 오류');
  if (now < Date.parse(previous.startedAt) || (previous.lastSnapshotAt && now <= Date.parse(previous.lastSnapshotAt))) return previous;
  if (snapshot.quoteOnly && !snapshot.marketOpen) return previous;
  const state = structuredClone(previous);
  const plan = planForDay(state, strategy, snapshot);
  const at = snapshot.asOf, date = snapshot.tradingDate;
  const trades = new Map(strategy.trades.map(t => [t.id, t]));
  const observed = new Map(snapshot.observations.map(item => [item.symbol, item]));
  // No backfill: only the new snapshot's entries plus already held instruments enter each private ledger.
  const fresh = snapshot.quoteOnly ? [] : strategy.trades.filter(t => t.entrySnapshotId === snapshot.id && t.entryAt === at);
  for (const id of BOOKS) {
    const book = state.books[id], ledger = book.ledger;
    const weight = paperAccountWeightPct(source, at);
    if (paperAccountWeightPct(ledger) !== weight) (ledger.weightChanges ??= []).push({ at, maxPositionPct: weight });
    if (source.buyPaused !== ledger.buyPaused) {
      ledger.buyPaused = source.buyPaused;
      ledger.controls.push({ at, buyPaused: source.buyPaused });
    }
    const signals = [...fresh];
    for (const [tradeId, buy] of accountBalances(ledger).buys) {
      const managed = book.managed[tradeId];
      const trade = managed ?? trades.get(tradeId);
      if (!trade) throw new Error('비교 계좌 보유 신호 누락 ' + tradeId);
      if (managed && managed.status === 'OPEN' && observed.has(buy.symbol)) {
        const decision = closeDecision(managed, snapshot, strategy, observed.get(buy.symbol));
        // The last accepted price is also the basis check for quote-only jumps after the shared trade closes.
        capturePaperTradeMeasurements({ ...strategy, trades: [managed], latestDecisions: [decision] }, snapshot);
      }
      signals.push(trade);
    }
    const before = ledger.orders.length;
    book.ledger = advancePaperAccount(ledger, { ...strategy, trades: signals }, snapshot, settled => {
      if (snapshot.marketOpen && isKrxTradingDay(date)) book.reason = entryReason(book, id, settled, date, plan);
      return book.reason;
    });
    for (const order of book.ledger.orders.slice(before)) {
      if (order.side !== 'BUY') continue;
      if (order.status === 'REJECTED' && order.statusReason === book.reason) book.skips++;
      if (!order.fill || (id !== 'D' && id !== 'E') || !plan?.learning?.selectedProfileId) continue;
      const trade = structuredClone(trades.get(order.tradeId)!);
      const rule = trade.entryDecision.adaptiveEvidence?.candidate.rule;
      if (!rule || signalRuleKey(rule) !== plan.key) throw new Error('매수 규칙과 매도 학습 불일치');
      trade.exitPolicy = freezePaperExitPolicy(plan.learning, at);
      trade.exitResearch = initializePaperExitResearch(trade);
      if (!trade.measurement) capturePaperTradeMeasurements({ ...strategy, trades: [trade],
        latestDecisions: [trade.entryDecision] }, snapshot);
      book.managed[trade.id] = trade;
      book.learned[trade.id] = { date, profile: trade.exitPolicy.profile.id };
    }
    const held = accountBalances(book.ledger).buys;
    for (const tradeId of Object.keys(book.managed)) if (!held.has(tradeId)) delete book.managed[tradeId];
  }
  state.lastSnapshotAt = at;
  return state;
}

export function competitionView(state: PaperCompetition, asOf: string): PaperCompetitionView {
  const plan = state.plans.at(-1), learned = plan?.learning, first = learned?.candidates[0];
  const exits = { RESPONSIVE: '민감형', BALANCED: '균형형', PATIENT: '여유형' };
  const rows = BOOKS.map((id): PaperCompetitionRow => {
    const book = state.books[id], ledger = book.ledger;
    const view = buildPaperAccountView(ledger, asOf), performance = paperAccountPerformance(ledger);
    return { id, label: labels[id], returnPct: view.returnPct, equity: view.equity,
      maxDrawdownPct: ledger.risk!.maxDrawdownPct, stale: view.positions.some(x => x.stale),
      closed: performance.closedCount, open: performance.openCount, winRatePct: performance.winRatePct,
      profitFactor: performance.profitFactor, pausedUntil: book.resume, skipped: book.skips,
      reason: ledger.buyPaused ? '기준 계좌의 신규 매수 정지' : book.reason };
  });
  return { startedAt: state.startedAt, lastSnapshotAt: state.lastSnapshotAt,
    initialCash: state.books.A.ledger.config.initialCash, weightPct: paperAccountWeightPct(state.books.A.ledger),
    rows, ruleLabel: plan?.label ?? null, recentFiveNetPct: plan?.recent ?? null,
    trainingDates: first?.training.dateCount ?? 0, validationDates: first?.validation.dateCount ?? 0,
    exitLabel: learned?.selectedProfileId ? exits[learned.selectedProfileId] : !plan?.key ? '검증 매수 규칙 대기'
      : learned?.reason === 'INSUFFICIENT_TRAINING' || learned?.reason === 'INSUFFICIENT_VALIDATION'
        ? '표본 부족 · 기존 매도 유지' : '수익 우위 미확인 · 기존 매도 유지',
    learnedEntries: Object.keys(state.books.D.learned).length };
}
