// @responsibility Run the default Shadow experiment cycle.
import type { PaperCollectionProgress, PaperExperimentView, PaperScanResult } from '../../../src/types/paperExperiment.js';
import { loadPaperExperimentLedger, savePaperExperimentLedger } from '../../persistence/paperExperimentRepo.js';
import { getStockByCode } from '../../persistence/krxStockMasterRepo.js';
import { collectPaperExperimentSnapshot, isPaperMarketOpen } from './paperExperimentCollector.js';
import { readPaperStorageMaintenance, runPaperStorageMaintenance } from '../../persistence/paperStorageMaintenance.js';
import { summarizeCurrentInvestorFlow } from './paperInvestorFlowStudy.js';
import { summarizePaperFeatureCoverage } from './paperObservationFeatures.js';
import {
  buildPaperExperimentView, capturePaperCostModel, createPaperExperiment, paperExperimentId, trimArchivedEntryBars, updatePaperOutcomes,
} from './paperExperimentPolicy.js';
import { getPaperIndexSeries, refreshPaperIndexSeries } from './paperIndexCollection.js';
import { buildPaperRelativeStrengthStudy } from './paperRelativeStrengthStudy.js';
import { advancePaperStrategy, loadPaperStrategyState, readPaperStrategyView } from './paperStrategyRuntime.js';
import { getArchivedPaperBarCheck, refreshPaperResearch, getPaperResearchView } from './paperResearchRuntime.js';
import { readPaperPriceMonitor } from './paperPriceMonitor.js';
import { paperScanIntervalMs } from './paperScanCadence.js';
import { competitionHoldings } from './paperCompetitionRuntime.js';
import { runPaperHolidayResearch } from './paperHolidayResearch.js';

let running: Promise<PaperScanResult> | null = null;
let collection: PaperCollectionProgress | undefined;
let lastResult: PaperScanResult | null = null;
let lastStartedAt = 0;

async function scan(): Promise<PaperScanResult> {
  const startedAt = new Date().toISOString();
  collection = { startedAt, lastProgressAt: startedAt, completed: 0, total: 0 };
  // Index benchmarks are fetched in the background; new bars re-run research immediately instead of waiting an hour.
  void refreshPaperIndexSeries().then(updated => { if (updated) refreshPaperResearch([], true); });
  // Local historical research can proceed even if the following market-data collection fails.
  refreshPaperResearch();
  const ledger = loadPaperExperimentLedger();
  const strategy = loadPaperStrategyState();
  if (strategy.ledger) runPaperStorageMaintenance(ledger, strategy.ledger, new Date(startedAt), isPaperMarketOpen(new Date(startedAt)));
  const openSymbols = [...new Set([
    ...competitionHoldings().map(item => item.symbol),
    ...ledger.experiments.filter((item) => item.status === 'OPEN').map((item) => item.symbol),
    ...(strategy.ledger?.trades ?? []).filter((item) => item.status === 'OPEN'
      || item.exitResearch && !item.exitResearch.completedAt).map((item) => item.symbol),
  ])];
  const snapshot = await collectPaperExperimentSnapshot(openSymbols, (completed, total) => {
    collection = { startedAt, lastProgressAt: new Date().toISOString(), completed, total };
  });
  const observations = new Map(snapshot.observations.map((item) => [item.symbol, item]));
  let completedCount = 0;
  ledger.experiments = ledger.experiments.map((experiment) => {
    const observation = observations.get(experiment.symbol);
    if (!observation) return experiment;
    const updated = updatePaperOutcomes(experiment, observation, snapshot.asOf);
    if (experiment.status === 'OPEN' && updated.status === 'COMPLETED') completedCount++;
    return updated;
  });
  const ids = new Set(ledger.experiments.map((item) => item.id));
  let openedCount = 0;
  for (const observation of snapshot.observations) {
    if (ids.has(paperExperimentId(observation.symbol, snapshot.tradingDate))) continue;
    const market = getStockByCode(observation.symbol)?.market === 'KOSDAQ' ? 'KOSDAQ' : 'KOSPI';
    const experiment = createPaperExperiment(snapshot, observation, capturePaperCostModel(market));
    if (!experiment) continue;
    ledger.experiments.push(experiment);
    ids.add(experiment.id);
    openedCount++;
  }
  const result: PaperScanResult = {
    snapshotId: snapshot.id, asOf: snapshot.asOf, candidateCount: snapshot.observations.length,
    durationMs: Date.now() - Date.parse(startedAt),
    observedCount: snapshot.observations.filter((item) => item.price !== null).length,
    openedCount, completedCount,
    missingPriceCount: snapshot.observations.filter((item) => item.price === null).length,
    marketOpen: snapshot.marketOpen,
    issues: snapshot.observations.flatMap((item) => item.issue ? [`${item.symbol}:${item.issue}`] : []),
    investorFlow: summarizeCurrentInvestorFlow(snapshot.observations, snapshot.asOf),
    featureCoverage: summarizePaperFeatureCoverage(snapshot.observations, snapshot.asOf),
    disclosures: snapshot.disclosures,
  };
  ledger.lastRun = result;
  const archived = getArchivedPaperBarCheck();
  if (archived) ledger.experiments = ledger.experiments.map((experiment) => {
    const entryObservation = trimArchivedEntryBars(experiment.entryObservation, experiment.tradingDate, archived);
    return entryObservation === experiment.entryObservation ? experiment : { ...experiment, entryObservation };
  });
  savePaperExperimentLedger(ledger);
  // Baseline is durable before strategy work; strategy failures never discard observations.
  // A holding monitor can commit while collection awaits I/O. Never restore that stale ledger.
  result.strategy = advancePaperStrategy(loadPaperStrategyState(), ledger.experiments, snapshot);
  return result;
}

export function runPaperExperimentScan(options: { scheduled: true }): Promise<PaperScanResult | null>;
export function runPaperExperimentScan(options?: { scheduled?: false }): Promise<PaperScanResult>;
export function runPaperExperimentScan(options: { scheduled?: boolean } = {}): Promise<PaperScanResult | null> {
  const now = new Date(), interval = paperScanIntervalMs(now);
  if (!running && options.scheduled && interval === null) return runPaperHolidayResearch(now).then(() => null);
  if (!running && options.scheduled && lastResult && !lastResult.strategy?.error
    && interval !== null && now.getTime() >= lastStartedAt && now.getTime() - lastStartedAt < interval) return Promise.resolve(lastResult);
  if (!running) {
    lastStartedAt = Date.now();
    running = scan().then(result => { lastResult = result; return result; })
      .catch(error => { lastResult = null; throw error; })
      .finally(() => { running = null; collection = undefined; });
  }
  return running;
}

export function getPaperExperimentView(includeAllRecords = false, options: { includeComparisons?: boolean } = {}): PaperExperimentView {
  const ledger = loadPaperExperimentLedger();
  const view = buildPaperExperimentView(ledger);
  const strategyState = loadPaperStrategyState();
  if (includeAllRecords) view.experiments = [...ledger.experiments].reverse();
  const includeComparisons = options.includeComparisons !== false;
  if (includeComparisons) view.relativeStrengthStudy = buildPaperRelativeStrengthStudy(ledger.experiments, getPaperIndexSeries().series,
    ledger.lastRun?.asOf ?? new Date().toISOString());
  const interval = paperScanIntervalMs();
  return { ...view, scanIntervalSeconds: interval === null ? null : interval / 1000, priceMonitor: readPaperPriceMonitor(strategyState), storageMaintenance: readPaperStorageMaintenance(), ...(collection ? { collection: { ...collection } } : {}),
    strategy: readPaperStrategyView(includeAllRecords, includeComparisons ? ledger.experiments : undefined, strategyState), research: getPaperResearchView() };
}
