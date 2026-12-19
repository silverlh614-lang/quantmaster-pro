// @responsibility Isolate comparison processing from the original Shadow pipeline.
import type { PaperAccountLedger, PaperAccountView } from '../../../src/types/paperAccount.js';
import type { PaperSnapshot } from '../../../src/types/paperExperiment.js';
import type { PaperStrategyLedger } from '../../../src/types/paperStrategy.js';
import { loadPaperAccount } from '../../persistence/paperAccountRepo.js';
import { loadCompetition, saveCompetition } from '../../persistence/paperCompetitionRepo.js';
import { accountBalances, accountNeedsSave } from './paperAccount.js';
import { advanceCompetition, BOOKS, competitionView, startCompetition } from './paperCompetition.js';

let failure: string | undefined;
function failed(error: unknown) {
  failure = '경쟁 가상계좌 기록 확인 필요 · 기존 계좌와 관측은 계속됩니다.';
  console.error('[PaperCompetition]', error instanceof Error ? error.message : String(error));
}
export function initializeCompetition(now = new Date()) {
  try {
    const source = loadPaperAccount();
    if (!source) return;
    const state = loadCompetition();
    if (state && state.sourceId !== source.id) throw new Error('기준 계좌 불일치');
    if (!state) saveCompetition(startCompetition(source, now.toISOString()), null);
    failure = undefined;
  } catch (error) { return failed(error); }
}

export function captureCompetition(source: PaperAccountLedger, strategy: PaperStrategyLedger, snapshot: PaperSnapshot) {
  try {
    const prior = loadCompetition();
    if (snapshot.quoteOnly && prior) {
      const quoted = new Set(snapshot.observations.map(o => o.symbol));
      if (!BOOKS.some(id => [...accountBalances(prior.books[id].ledger).buys.values()].some(buy => quoted.has(buy.symbol)))) return;
    }
    const before = prior ?? startCompetition(source, snapshot.asOf);
    const after = advanceCompetition(before, source, strategy, snapshot);
    if (after !== before && (!prior || !snapshot.quoteOnly || BOOKS.some(id =>
      accountNeedsSave(before.books[id].ledger, after.books[id].ledger)
      || JSON.stringify(before.books[id].managed) !== JSON.stringify(after.books[id].managed)
      || before.books[id].resume !== after.books[id].resume))) saveCompetition(after, prior);
    failure = undefined;
  } catch (error) { return failed(error); }
}
export function readCompetition(asOf: string): Pick<PaperAccountView, 'competition' | 'competitionError'> {
  try {
    const state = loadCompetition();
    return { ...(state ? { competition: competitionView(state, asOf) } : {}), ...(failure ? { competitionError: failure } : {}) };
  } catch (error) { failed(error); return { competitionError: failure }; }
}
export function competitionHoldings(): Array<{ symbol: string; name: string }> {
  try {
    const state = loadCompetition();
    return state ? BOOKS.flatMap(id => [...accountBalances(state.books[id].ledger).buys.values()]
      .map(({ symbol, name }) => ({ symbol, name }))) : [];
  } catch (error) { failed(error); return []; }
}
