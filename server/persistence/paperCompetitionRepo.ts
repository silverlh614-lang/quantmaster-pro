// @responsibility Atomically persist validated comparison account checkpoints.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, ensureDataDir } from './paths.js';
import { BOOKS, type PaperCompetition } from '../trading/paper/paperCompetition.js';
import { assertPaperAccount } from '../trading/paper/paperAccountValidation.js';
import { assertPaperAdaptiveExit, assertPaperExitLearning } from '../trading/paper/paperAdaptiveExitValidation.js';
import { accountBalances } from '../trading/paper/paperAccount.js';
import { toKstDateKey } from '../calendar/krxTradingCalendar.js';

export const COMPETITION_FILE = path.join(DATA_DIR, 'paper-competition.json');
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('경쟁 계좌 원장 검증 실패 · 원본 유지');
}
function validate(state: PaperCompetition) {
  check(state?.version === 1 && state.sourceId && Number.isFinite(Date.parse(state.startedAt))
    && (state.lastSnapshotAt === null || Date.parse(state.lastSnapshotAt) >= Date.parse(state.startedAt))
    && Array.isArray(state.plans) && Object.keys(state.books).length === BOOKS.length);
  let prior = '';
  for (const plan of state.plans) {
    check(plan.date > prior && state.lastSnapshotAt && plan.date <= toKstDateKey(state.lastSnapshotAt)
      && (plan.recent === null || Number.isFinite(plan.recent)) && !!plan.key === !!plan.learning);
    if (plan.learning) {
      assertPaperExitLearning(plan.learning, state.lastSnapshotAt);
      check(toKstDateKey(plan.learning.evaluatedAt) === plan.date);
    }
    prior = plan.date;
  }
  for (const id of BOOKS) {
    const book = state.books[id], ledger = book.ledger;
    assertPaperAccount(ledger);
    check(ledger.id === 'competition-' + id && ledger.risk && ledger.startedAt === state.startedAt
      && ledger.lastSnapshotAt === state.lastSnapshotAt && !ledger.config.includeExploration
      && JSON.stringify(ledger.config) === JSON.stringify(state.books.A.ledger.config)
      && Number.isFinite(book.peak) && book.peak >= 0 && Number.isSafeInteger(book.skips) && book.skips >= 0
      && (book.resume === null || /^\d{4}-\d{2}-\d{2}$/.test(book.resume))
      && (book.reason === null || typeof book.reason === 'string'));
    const held = accountBalances(ledger).buys;
    const learned = new Map(ledger.orders.filter(o => o.side === 'BUY' && o.fill).map(o => [o.tradeId, o]));
    for (const [key, entry] of Object.entries(book.learned)) {
      const buy = learned.get(key);
      check((id === 'D' || id === 'E') && buy && toKstDateKey(buy.signalAt) === entry.date
        && state.plans.find(p => p.date === entry.date)?.learning?.selectedProfileId === entry.profile
        && held.has(key) === Object.hasOwn(book.managed, key));
    }
    for (const [key, trade] of Object.entries(book.managed)) {
      check(held.get(key)?.symbol === trade.symbol && key === trade.id && state.lastSnapshotAt
        && trade.exitPolicy?.origin === 'FORWARD_LEARNED' && trade.exitPolicy.profile.id === book.learned[key]?.profile);
      assertPaperAdaptiveExit(trade, state.lastSnapshotAt);
    }
  }
}
export function loadCompetition(): PaperCompetition | null {
  if (!fs.existsSync(COMPETITION_FILE)) return null;
  const state: PaperCompetition = JSON.parse(fs.readFileSync(COMPETITION_FILE, 'utf8'));
  validate(state);
  return state;
}
export function saveCompetition(next: PaperCompetition, prior: PaperCompetition | null) {
  validate(next);
  // A single synchronous writer; require the exact checkpoint that was read before advancing it.
  const previous = fs.existsSync(COMPETITION_FILE) ? fs.readFileSync(COMPETITION_FILE, 'utf8') : null;
  check(previous === (prior ? JSON.stringify(prior) : null));
  if (prior) {
    check(prior.sourceId === next.sourceId && prior.startedAt === next.startedAt && next.lastSnapshotAt
      && (!prior.lastSnapshotAt || Date.parse(next.lastSnapshotAt) > Date.parse(prior.lastSnapshotAt))
      && JSON.stringify(next.plans.slice(0, prior.plans.length)) === JSON.stringify(prior.plans));
    for (const id of BOOKS) {
      const old = prior.books[id].ledger, current = next.books[id].ledger;
      check(JSON.stringify(old.config) === JSON.stringify(current.config) && old.orders.length <= current.orders.length);
      old.orders.forEach((order, i) => {
        if (order.status !== 'PENDING') check(JSON.stringify(order) === JSON.stringify(current.orders[i]));
        else check(order.id === current.orders[i].id && order.quantity === current.orders[i].quantity);
      });
    }
  }
  ensureDataDir();
  const temp = COMPETITION_FILE + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(next), { encoding: 'utf8', flag: 'wx', flush: true });
    fs.renameSync(temp, COMPETITION_FILE);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}
