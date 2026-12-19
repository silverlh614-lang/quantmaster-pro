// @responsibility Verify the prospective comparison lifecycle.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPaperAccount } from './paperAccount.js';
import { accountSignalFixture } from './paperAccountFixtures.js';
import { matureAdaptiveSamples, adaptiveTestSnapshot } from './paperAdaptiveFixtures.js';
import { selectPaperAdaptiveState } from './paperAdaptiveSelection.js';
import { advanceCompetition, BOOKS, competitionView, startCompetition } from './paperCompetition.js';
import { evaluatePaperHoldingPrices } from './paperStrategyPolicy.js';
import { addBusinessDaysFromKstDate } from '../krxHolidays.js';

function sample() {
  const { snapshot, strategy, trade } = accountSignalFixture();
  const source = createPaperAccount({ initialCash: 10000, maxPositionPct: 100, includeExploration: false },
    '2026-09-18T00:00:00Z', 'original');
  const start = startCompetition(source, source.startedAt);
  return { source, start, snapshot, strategy, trade };
}
describe('forward-only comparisons', () => {
  it('uses five matured entry dates and ignores the order of the stored observations', () => {
    const experiments = matureAdaptiveSamples({ selectedReturns: (_, index) => [1, index >= 27 ? 6 : 12, 1] });
    const state = selectPaperAdaptiveState(undefined, experiments.reverse(), adaptiveTestSnapshot().asOf);
    const score = state.candidates.find(c => c.active)!.validation;
    expect(score.recentFiveNetPct).toBeCloseTo(6);
    expect(score.meanNetReturnPct!).toBeGreaterThan(score.recentFiveNetPct!);
  });
  it('keeps all five independent, ignores duplicates and preserves the original account and strategy', () => {
    const f = sample(), copy = structuredClone(f);
    const first = advanceCompetition(f.start, f.source, f.strategy, f.snapshot);
    expect(f).toEqual(copy);
    expect(first.plans[0].recent).toBeGreaterThan(0);
    expect(first.plans[0].learning?.reason).toBe('INSUFFICIENT_TRAINING');
    expect(competitionView(first, f.snapshot.asOf).rows.map(row => row.open)).toEqual([1, 1, 1, 1, 1]);
    expect(advanceCompetition(first, f.source, f.strategy, f.snapshot)).toBe(first);
    expect(new Set(BOOKS.map(k => first.books[k].ledger.orders[0])).size).toBe(5);
    expect(first.books.D.managed).toEqual({});
    const after = startCompetition(f.source, '2026-09-18T01:00:01Z');
    expect(advanceCompetition(after, f.source, f.strategy, f.snapshot)).toBe(after);
  });
  it('pauses B and E on the latest five completed dates only and keeps the day frozen', () => {
    const f = sample();
    const candidate = f.strategy.adaptive!.candidates.find(c => c.active)!;
    candidate.validation.recentFiveNetPct = -0.1;
    const first = advanceCompetition(f.start, f.source, f.strategy, f.snapshot);
    const view = competitionView(first, f.snapshot.asOf);
    expect(view.rows.map(row => row.open)).toEqual([1, 0, 1, 1, 0]);
    expect(view.rows.map(row => row.skipped)).toEqual([0, 1, 0, 0, 1]);
    candidate.validation.recentFiveNetPct = 10;
    f.snapshot.asOf = '2026-09-18T01:03:00Z'; f.snapshot.id = 'later';
    const later = advanceCompetition(first, f.source, f.strategy, f.snapshot);
    expect(later.plans).toEqual(first.plans);
    expect(later.books.B.ledger.orders).toHaveLength(1);
  });
  it('honors operator controls, refuses stale data, and never backfills earlier signals', () => {
    const f = sample(); f.source.buyPaused = true;
    const first = advanceCompetition(f.start, f.source, f.strategy, f.snapshot);
    expect(BOOKS.every(k => first.books[k].ledger.orders[0].status === 'REJECTED')).toBe(true);
    f.source.buyPaused = false; f.snapshot.observations[0].observedAt = '2026-09-18T00:30:00Z';
    const stale = advanceCompetition(f.start, f.source, f.strategy, f.snapshot);
    expect(BOOKS.every(k => !stale.books[k].ledger.orders[0].fill)).toBe(true);
    f.snapshot.id = 'next'; f.snapshot.asOf = '2026-09-18T01:03:00Z';
    const skipped = advanceCompetition(f.start, f.source, f.strategy, f.snapshot);
    expect(skipped.books.A.ledger.orders).toHaveLength(0);
  });
  it('settles sales before braking C and E and resumes on the fifth KRX session', () => {
    const f = sample();
    const first = advanceCompetition(f.start, f.source, f.strategy, f.snapshot);
    f.snapshot.quoteOnly = true; f.snapshot.asOf = '2026-09-18T01:01:00Z'; f.snapshot.id = 'drop';
    Object.assign(f.snapshot.observations[0], { price: 90, observedAt: f.snapshot.asOf });
    f.strategy = evaluatePaperHoldingPrices(f.strategy, f.snapshot);
    const closed = advanceCompetition(first, f.source, f.strategy, f.snapshot);
    const resume = addBusinessDaysFromKstDate(f.snapshot.tradingDate, 5);
    expect(BOOKS.map(id => closed.books[id].resume)).toEqual([null, null, resume, null, resume]);
    expect(BOOKS.every(id => closed.books[id].ledger.orders[1]?.fill?.quote.price === 90)).toBe(true);
    f.snapshot.asOf = resume + 'T01:00:00Z'; f.snapshot.tradingDate = resume;
    const next = advanceCompetition(closed, f.source, f.strategy, f.snapshot);
    expect(next.books.E.resume).toBeNull();
    expect(next.books.E.ledger.risk?.maxDrawdownPct).toBeCloseTo(10);
  });
});

describe('comparison checkpoints', () => {
  let directory: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qmp-comp-'));
    vi.stubEnv('PERSIST_DATA_DIR', directory);
    vi.resetModules();
  });
  afterEach(() => {
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    for (const file of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, file));
    fs.rmdirSync(directory);
  });
  it('resumes all books, rejects stale writers and isolates a corrupt file from original fills', async () => {
    const f = sample();
    const sourceRepo = await import('../../persistence/paperAccountRepo.js');
    const repo = await import('../../persistence/paperCompetitionRepo.js');
    const runtime = await import('./paperCompetitionRuntime.js');
    expect(path.dirname(repo.COMPETITION_FILE)).toBe(directory);
    sourceRepo.savePaperAccount(f.source);
    runtime.initializeCompetition(new Date(f.source.startedAt));
    const old = repo.loadCompetition()!;
    runtime.captureCompetition(f.source, f.strategy, f.snapshot);
    vi.resetModules();
    const restarted = await import('./paperCompetitionRuntime.js');
    restarted.initializeCompetition();
    restarted.captureCompetition(f.source, f.strategy, f.snapshot);
    const restored = repo.loadCompetition()!;
    expect(restored.books.E.ledger.orders).toHaveLength(1);
    expect(() => repo.saveCompetition(restored, old)).toThrow();
    const invalid = structuredClone(restored); invalid.books.D.ledger.orders[0].fill!.cashDelta++;
    expect(() => repo.saveCompetition(invalid, restored)).toThrow();
    fs.writeFileSync(repo.COMPETITION_FILE, '{broken');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const original = await import('./paperAccountRuntime.js');
    original.captureVirtualAccount(f.strategy, f.snapshot);
    expect(sourceRepo.loadPaperAccount()!.orders[0].fill).toBeTruthy();
    expect(original.readVirtualAccount().competitionError).toBeTruthy();
    expect(log).toHaveBeenCalled();
    expect(fs.readFileSync(repo.COMPETITION_FILE, 'utf8')).toBe('{broken');
  });
});
