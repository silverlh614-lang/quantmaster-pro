// @responsibility Verify isolated account failures preserve signal processing.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaperAccountLedger } from '../../../src/types/paperAccount.js';
import { createPaperAccount } from './paperAccount.js';
import { legacyStrategyLedger, strategyTestSnapshot } from './paperStrategyFixtures.js';
const mocks = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn(), saveBooks: vi.fn() }));
vi.mock('../../persistence/paperAccountRepo.js', () => ({ loadPaperAccount: mocks.load, savePaperAccount: mocks.save }));
vi.mock('../../persistence/paperCompetitionRepo.js', () => ({ loadCompetition: () => null, saveCompetition: mocks.saveBooks }));
import { captureVirtualAccount, changeVirtualAccountWeight, readVirtualAccount, startVirtualAccount, pauseVirtualAccountBuys, virtualAccountHoldings } from './paperAccountRuntime.js';

beforeEach(() => { vi.resetAllMocks(); mocks.load.mockReturnValue(null); });
describe('virtual account runtime', () => {
  it('rejects new exploration-enabled accounts without changing existing research', () => {
    expect(() => startVirtualAccount({ initialCash: 10000, maxPositionPct: 20, includeExploration: true })).toThrow('검증 신호만');
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it('does not auto-create an account or alter source signals', () => {
    const ledger = legacyStrategyLedger(), original = JSON.stringify(ledger);
    captureVirtualAccount(ledger, strategyTestSnapshot());
    expect(mocks.save).not.toHaveBeenCalled(); expect(JSON.stringify(ledger)).toBe(original);
  });
  it('reports persistence failure without throwing into baseline or strategy processing', () => {
    const account = createPaperAccount({ initialCash: 10000, maxPositionPct: 20, includeExploration: false }, '2026-09-18T00:59:00Z', 'id');
    mocks.load.mockReturnValue(account); mocks.save.mockImplementationOnce(() => { throw new Error('disk full'); });
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => captureVirtualAccount(legacyStrategyLedger(), strategyTestSnapshot())).not.toThrow();
      expect(mocks.saveBooks).not.toHaveBeenCalled();
      expect(readVirtualAccount().error).toContain('disk full'); expect(account.lastSnapshotAt).toBeNull(); expect(logger).toHaveBeenCalled();
      captureVirtualAccount(legacyStrategyLedger(), strategyTestSnapshot());
      expect(mocks.saveBooks).toHaveBeenCalledOnce();
      expect(readVirtualAccount().error).toBeUndefined();
    } finally { logger.mockRestore(); }
  });
  it('does not rewrite an idle account for every quote batch', () => {
    const snapshot = strategyTestSnapshot();
    const account = { ...createPaperAccount({ initialCash: 10000, maxPositionPct: 20, includeExploration: false }, '2026-09-18T00:59:00Z', 'id'),
      lastSnapshotAt: '2026-09-18T00:59:30Z' };
    mocks.load.mockReturnValue(account);
    captureVirtualAccount({ ...legacyStrategyLedger(), trades: [] }, { ...snapshot, quoteOnly: true });
    expect(mocks.save).not.toHaveBeenCalled(); expect(readVirtualAccount().error).toBeUndefined();
    captureVirtualAccount({ ...legacyStrategyLedger(), trades: [] }, { ...snapshot, quoteOnly: true, asOf: '2026-09-18T01:04:30Z' });
    expect(mocks.save).toHaveBeenCalledOnce();
  });
  it('retains account configuration across pauses and prevents resetting an existing account', () => {
    mocks.save.mockImplementation((account: PaperAccountLedger) => mocks.load.mockReturnValue(structuredClone(account)));
    const config = { initialCash: 10000, maxPositionPct: 20, includeExploration: false }, now = new Date('2026-09-18T01:00:00Z');
    const created = startVirtualAccount(config, now);
    expect(() => startVirtualAccount(config, now)).toThrow('VIRTUAL_ACCOUNT_EXISTS');
    const paused = pauseVirtualAccountBuys(created.account!.id, true, now);
    expect(paused.account).toMatchObject({ config, buyPaused: true, controls: [{ at: now.toISOString(), buyPaused: true }] });
    expect(virtualAccountHoldings()).toEqual([]);
  });
  it('records a weight change once for later buys and keeps the starting configuration', () => {
    mocks.save.mockImplementation((account: PaperAccountLedger) => mocks.load.mockReturnValue(structuredClone(account)));
    const config = { initialCash: 10000, maxPositionPct: 20, includeExploration: false }, now = new Date('2026-09-18T01:00:00Z');
    const id = startVirtualAccount(config, now).account!.id, later = new Date('2026-09-18T02:00:00Z');
    expect(() => changeVirtualAccountWeight('other', 10, later)).toThrow('다시 조회');
    for (const bad of [0, 101, Number.NaN]) expect(() => changeVirtualAccountWeight(id, bad, later)).toThrow('1~100%');
    const changed = changeVirtualAccountWeight(id, 10, later);
    expect(changed.account).toMatchObject({ config, weightChanges: [{ at: later.toISOString(), maxPositionPct: 10 }] });
    mocks.save.mockClear();
    changeVirtualAccountWeight(id, 10, new Date('2026-09-18T03:00:00Z'));
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
