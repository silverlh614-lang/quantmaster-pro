// @responsibility Reassess independent Shadow feature rules using dated baseline evidence.
import type { PaperExperiment, PaperObservation } from '../../../src/types/paperExperiment.js';
import { PAPER_FEATURES, type PaperFeatureKey } from '../../../src/types/paperObservationFeatures.js';
import { PAPER_ACTIVATION_GATE, paperPlaceboChance, type PaperAdaptiveCandidate, type PaperAdaptiveFeatureKey, type PaperAdaptivePlacebo,
  type PaperAdaptivePolicy, type PaperAdaptiveRule, type PaperAdaptiveState, type PaperAdaptiveStats,
  type PaperIndicatorInvention } from '../../../src/types/paperAdaptive.js';
import { PAPER_INVENTED_FEATURE_CUTS, paperIndicatorFormulaId, paperIndicatorFormulaValue, paperIndicatorFormulaOperands,
  type PaperIndicatorFormula } from '../../../src/types/paperIndicatorFormula.js';
import { toKstDateKey, isKrxTradingDay, previousKrxTradingDay } from '../../calendar/krxTradingCalendar.js';
import { addBusinessDaysFromKstDate } from '../krxHolidays.js';
import { calculatePaperReturn } from './paperAccounting.js';
import { paperPriceBasisFactor } from './paperPriceBasis.js';
import { paperStrategyCohort, scheduledPaperClose } from './paperStrategyEvidence.js';
import { discoverPaperIndicators } from './paperIndicatorDiscovery.js';
import { selectPaperShadowExploration } from './paperShadowExploration.js';
import type { PaperProgramProposal } from './paperProgramResearch.js';
import type { PaperStrategyTrade } from '../../../src/types/paperStrategy.js';

export const PAPER_ADAPTIVE_POLICY: Readonly<PaperAdaptivePolicy> = Object.freeze({
  version: 'adaptive-features-v1', maturityModel: 'per-horizon-v1', activationModel: 'placebo-gated-v1', windowEntryDates: 60, trainingFraction: 0.7,
  minimumSamples: 10, minimumEntryDates: 3, activationMarginDailyPct: 0.05,
  replacementMarginDailyPct: 0.05, maxActiveRules: 3,
});
export const PAPER_PLACEBO_PERMUTATIONS = 50;
const keys = Object.keys(PAPER_FEATURES) as PaperFeatureKey[];
const horizons = [1, 3, 5] as const;
interface Row { experiment: PaperExperiment; returns: Array<number | undefined>; availableAt: Array<number | undefined>;
  cell: string; values: Partial<Record<PaperAdaptiveFeatureKey, number>> }
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
export const adaptiveRuleId = (rule: PaperAdaptiveRule) => `${rule.feature}:${rule.bucket}:D${rule.horizon}`;

function featureValues(observation: PaperObservation, asOf: string) {
  const features = observation.features;
  if (!features || features.version !== 'observation-features-v1'
    || !(Date.parse(features.asOf) <= Date.parse(asOf))
    || !(Date.parse(features.asOf) >= Date.parse(`${toKstDateKey(new Date(asOf))}T00:00:00+09:00`))) return null;
  return features.values;
}
export function adaptiveFeatureValue(observation: PaperObservation, key: PaperAdaptiveFeatureKey, asOf: string,
  invention?: PaperIndicatorInvention): number | null {
  const values = featureValues(observation, asOf);
  if (!values) return null;
  if (invention) return invention.id === key ? paperIndicatorFormulaValue(invention.formula, values) : null;
  const value = values[key as PaperFeatureKey];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
const ruleCuts = (rule: PaperAdaptiveRule): readonly number[] => rule.feature.startsWith('invented:')
  ? PAPER_INVENTED_FEATURE_CUTS : PAPER_FEATURES[rule.feature as PaperFeatureKey].cuts;
export function adaptiveRuleMatches(observation: PaperObservation, rule: PaperAdaptiveRule, asOf: string): boolean {
  const value = adaptiveFeatureValue(observation, rule.feature, asOf, rule.invention);
  const cuts = ruleCuts(rule);
  return value !== null && value >= (cuts[rule.bucket - 1] ?? -Infinity) && value < (cuts[rule.bucket] ?? Infinity);
}

/**
 * An outcome recorded across a KIS re-basing (병합·분할 등) compared a raw entry price with a rescaled close. The first
 * later entry of the same stock shows the rescaled series against this entry's recorded closes; such outcomes leave
 * research (ADR-0701). Only records entered before the cutoff are compared, so the result is reproducible.
 */
type SymbolEntry = { at: number; experiment: PaperExperiment };
function rebasedBefore(experiment: PaperExperiment, availableAt: string, entries: readonly SymbolEntry[]): boolean {
  const at = Date.parse(availableAt);
  let low = 0, high = entries.length;
  while (low < high) { const middle = (low + high) >> 1; if (entries[middle].at < at) low = middle + 1; else high = middle; }
  const next = entries[low]?.experiment;
  const basis = next && paperPriceBasisFactor(experiment.entryObservation.dailyCloses, next.entryObservation.dailyCloses, experiment.tradingDate);
  return Boolean(basis && basis.factor !== 1);
}

function matureRows(experiments: PaperExperiment[], cutoffAt: string, excluded = { rebased: 0 }): Row[] {
  const cutoff = Date.parse(cutoffAt), seen = new Set<string>(), rows: Row[] = [];
  const schedules = new Map<string, Array<{ date: string; closeAt: number }>>();
  const ordered = [...experiments].sort((a, b) => a.entryAt.localeCompare(b.entryAt) || a.id.localeCompare(b.id));
  const bySymbol = new Map<string, SymbolEntry[]>();
  for (const experiment of ordered) {
    const at = Date.parse(experiment.entryAt);
    if (!(at < cutoff)) continue;
    const list = bySymbol.get(experiment.symbol);
    if (list) list.push({ at, experiment }); else bySymbol.set(experiment.symbol, [{ at, experiment }]);
  }
  for (const list of bySymbol.values()) list.sort((a, b) => a.at - b.at);
  for (const experiment of ordered) {
    const entryMs = Date.parse(experiment.entryAt), observation = experiment.entryObservation;
    const key = `${experiment.symbol}:${experiment.tradingDate}`;
    if (seen.has(key) || experiment.strategyVersion !== 'shadow-baseline-v1'
      || !/^\d{6}$/.test(experiment.symbol) || !Number.isFinite(entryMs) || !(entryMs < cutoff)
      || !isKrxTradingDay(experiment.tradingDate) || toKstDateKey(new Date(entryMs)) !== experiment.tradingDate
      || observation.symbol !== experiment.symbol || observation.price !== experiment.entryPrice
      || !(Date.parse(observation.observedAt) <= entryMs) || toKstDateKey(new Date(observation.observedAt)) !== experiment.tradingDate
      || !(experiment.entryPrice > 0) || !Number.isFinite(experiment.entryPrice)
      || ![experiment.costModel.buyFeeRate, experiment.costModel.sellFeeRate, experiment.costModel.sellTaxRate,
        experiment.costModel.slippageRate].every(rate => Number.isFinite(rate) && rate >= 0)) continue;
    const recorded = featureValues(observation, experiment.entryAt);
    if (!recorded) continue;
    const values: Partial<Record<PaperFeatureKey, number>> = {};
    for (const feature of keys) if (typeof recorded[feature] === 'number' && Number.isFinite(recorded[feature])) values[feature] = recorded[feature]!;
    if (!Object.keys(values).length) continue;
    let schedule = schedules.get(experiment.tradingDate);
    if (!schedule) {
      schedule = horizons.map(horizon => { const date = addBusinessDaysFromKstDate(experiment.tradingDate, horizon); return { date, closeAt: Date.parse(scheduledPaperClose(date)) }; });
      schedules.set(experiment.tradingDate, schedule);
    }
    const returns: Array<number | undefined> = horizons.map(() => undefined), availableAt: Array<number | undefined> = horizons.map(() => undefined);
    for (const horizon of horizons) {
      const outcomes = experiment.outcomes.filter(item => item.horizon === horizon), outcome = outcomes[0];
      const index = horizons.indexOf(horizon), { date, closeAt } = schedule[index];
      if (outcomes.length !== 1 || outcome.tradingDate !== date || !(outcome.exitPrice > 0) || !Number.isFinite(outcome.exitPrice)
        || !(Date.parse(outcome.availableAt) < cutoff) || !(Date.parse(outcome.availableAt) >= closeAt)) continue;
      if (rebasedBefore(experiment, outcome.availableAt, bySymbol.get(experiment.symbol) ?? [])) { excluded.rebased++; continue; }
      const netReturn = calculatePaperReturn(experiment.entryPrice, outcome.exitPrice, experiment.costModel).netReturnPct;
      if (!Number.isFinite(netReturn)) continue;
      returns[index] = netReturn; availableAt[index] = Date.parse(outcome.availableAt);
    }
    if (returns.every(value => value === undefined)) continue;
    seen.add(key);
    rows.push({ experiment, returns, values, availableAt,
      cell: `${experiment.tradingDate}:${observation.market ?? 'UNKNOWN'}:${paperStrategyCohort(observation, experiment.entryAt) ?? 'UNKNOWN'}` });
  }
  return rows;
}

function stats(rows: Row[], rule: PaperAdaptiveRule, recent = false): PaperAdaptiveStats {
  const index = horizons.indexOf(rule.horizon);
  const selected: Row[] = [];
  const cuts = ruleCuts(rule);
  const lower = cuts[rule.bucket - 1] ?? -Infinity, upper = cuts[rule.bucket] ?? Infinity;
  const cells = new Map<string, { date: string; count: number; sum: number; selectedCount: number; selectedSum: number }>();
  for (const row of rows) {
    const value = row.values[rule.feature], netReturn = row.returns[index];
    if (value === undefined || netReturn === undefined) continue;
    const cell = cells.get(row.cell) ?? { date: row.experiment.tradingDate, count: 0, sum: 0, selectedCount: 0, selectedSum: 0 };
    cell.count++; cell.sum += netReturn;
    if (value >= lower && value < upper) {
      selected.push(row); cell.selectedCount++; cell.selectedSum += netReturn;
    }
    cells.set(row.cell, cell);
  }
  // Equal weight per date, then per market/news-trend cell within that date. Controls include the selected rows.
  const dates = new Map<string, { net: number[]; excess: number[] }>();
  for (const cell of cells.values()) if (cell.selectedCount) {
    const date = dates.get(cell.date) ?? { net: [], excess: [] };
    date.net.push(cell.selectedSum / cell.selectedCount);
    date.excess.push((cell.selectedSum / cell.selectedCount - cell.sum / cell.count) / rule.horizon);
    dates.set(cell.date, date);
  }
  const daily = [...dates.values()].map(value => ({ net: mean(value.net), excess: mean(value.excess) }));
  return { sampleCount: selected.length, dateCount: dates.size,
    symbolCount: new Set(selected.map(row => row.experiment.symbol)).size, experimentIds: selected.map(row => row.experiment.id),
    // matureRows is chronological. Only the already matured outcome of this horizon enters a cell.
    ...(recent && daily.length >= 5 ? { recentFiveNetPct: mean(daily.slice(-5).map(item => item.net)) } : {}),
    meanNetReturnPct: daily.length ? mean(daily.map(item => item.net)) : null,
    meanDailyExcessPct: daily.length ? mean(daily.map(item => item.excess)) : null };
}
const sufficient = (value: PaperAdaptiveStats) => value.sampleCount >= PAPER_ADAPTIVE_POLICY.minimumSamples
  && value.dateCount >= PAPER_ADAPTIVE_POLICY.minimumEntryDates;
// Validation needs more dates than training so a few days of one market mood cannot connect a rule.
const sufficientValidation = (value: PaperAdaptiveStats) => value.sampleCount >= PAPER_ADAPTIVE_POLICY.minimumSamples
  && value.dateCount >= PAPER_ACTIVATION_GATE.minimumValidationDates;
const positive = (value: PaperAdaptiveStats) => (value.meanNetReturnPct ?? -Infinity) > 0 && (value.meanDailyExcessPct ?? -Infinity) > 0;
const score = (value: PaperAdaptiveCandidate) => value.training.meanDailyExcessPct ?? -Infinity;
const rank = (a: PaperAdaptiveCandidate, b: PaperAdaptiveCandidate) => score(b) - score(a)
  || a.rule.horizon - b.rule.horizon || adaptiveRuleId(a.rule).localeCompare(adaptiveRuleId(b.rule));

function candidate(rule: PaperAdaptiveRule, train: Row[], test: Row[], previous: PaperAdaptiveState | undefined,
  training = rule.invention ? structuredClone(rule.invention.training) : stats(train, rule)): PaperAdaptiveCandidate {
  const validation = stats(test, rule, true);
  const retained = previous?.candidates.some(item => item.active && adaptiveRuleId(item.rule) === adaptiveRuleId(rule));
  const hasTrainingOutcomes = train.some(row => row.returns[horizons.indexOf(rule.horizon)] !== undefined);
  const rejectedValidation = !sufficient(training) && sufficientValidation(validation)
    && (validation.meanNetReturnPct! < 0 || validation.meanDailyExcessPct! < 0);
  const reason = rejectedValidation ? 'NO_VALIDATION_EDGE'
    : !training.sampleCount ? (hasTrainingOutcomes ? 'MISSING_INPUT' : 'INSUFFICIENT_TRAINING') : !sufficient(training) ? 'INSUFFICIENT_TRAINING'
    : !positive(training) ? 'NO_TRAINING_EDGE' : !sufficientValidation(validation) ? (rule.invention ? 'FORWARD_OBSERVATION' : 'INSUFFICIENT_VALIDATION')
      : !positive(validation) || validation.meanDailyExcessPct! <= (retained ? 0 : PAPER_ADAPTIVE_POLICY.activationMarginDailyPct)
        ? 'NO_VALIDATION_EDGE' : 'ACTIVE';
  return { rule, training, validation, active: reason === 'ACTIVE', reason };
}

function chooseFormula(formula: PaperIndicatorFormula, train: Row[]): PaperAdaptiveCandidate | null {
  const feature = paperIndicatorFormulaId(formula);
  const rules = Array.from({ length: PAPER_INVENTED_FEATURE_CUTS.length + 1 }, (_, bucket) =>
    horizons.map(horizon => candidate({ feature, bucket, horizon }, train, [], undefined))).flat();
  const chosen = rules.sort((a, b) => Number(sufficient(b.training) && positive(b.training)) - Number(sufficient(a.training) && positive(a.training))
    || Number(sufficient(b.training)) - Number(sufficient(a.training)) || rank(a, b))[0];
  const paired = train.filter(row => row.values[feature] !== undefined && row.returns[horizons.indexOf(chosen.rule.horizon)] !== undefined);
  for (const operand of paperIndicatorFormulaOperands(formula)) {
    if (new Set(paired.map(row => row.values[operand.feature])).size < 2) return null;
  }
  const ids = new Set(chosen.training.experimentIds);
  for (const operand of paperIndicatorFormulaOperands(formula)) {
    const cuts: readonly number[] = PAPER_FEATURES[operand.feature].cuts;
    for (let bucket = 0; bucket <= cuts.length; bucket++) {
      const lower = cuts[bucket - 1] ?? -Infinity, upper = cuts[bucket] ?? Infinity;
      const source = paired.filter(row => row.values[operand.feature]! >= lower && row.values[operand.feature]! < upper);
      if (source.length === ids.size && source.every(row => ids.has(row.experiment.id))) return null;
    }
  }
  return chosen;
}

function rankCandidates(candidates: PaperAdaptiveCandidate[], previous: PaperAdaptiveState | undefined): void {
  const eligible = candidates.filter(item => item.active).sort(rank);
  // Retain still-valid active indicators when a challenger only marginally changes the ranking.
  eligible.sort((a, b) => {
    const retained = (item: PaperAdaptiveCandidate) => previous?.candidates.some(old => old.active && adaptiveRuleId(old.rule) === adaptiveRuleId(item.rule)) ? PAPER_ADAPTIVE_POLICY.replacementMarginDailyPct : 0;
    return score(b) + retained(b) - score(a) - retained(a) || rank(a, b);
  });
  const activeIds = new Set(eligible.slice(0, PAPER_ADAPTIVE_POLICY.maxActiveRules).map(item => adaptiveRuleId(item.rule)));
  for (const item of candidates) if (item.active && !activeIds.has(adaptiveRuleId(item.rule))) { item.active = false; item.reason = 'RANKED_OUT'; }
}

function chooseFeature(feature: PaperFeatureKey, train: Row[], test: Row[], previous: PaperAdaptiveState | undefined): PaperAdaptiveCandidate {
  const rules = Array.from({ length: PAPER_FEATURES[feature].cuts.length + 1 }, (_, bucket) =>
    horizons.map(horizon => candidate({ feature, bucket, horizon }, train, [], undefined))).flat();
  // Choose the range and horizon on training only, never retune them to the validation results.
  rules.sort((a, b) => Number(sufficient(b.training) && positive(b.training)) - Number(sufficient(a.training) && positive(a.training))
    || Number(sufficient(b.training)) - Number(sufficient(a.training)) || rank(a, b));
  let chosen = candidate(rules[0].rule, train, test, previous);
  const old = previous?.candidates.find(item => item.active && item.rule.feature === feature);
  if (old) {
    const incumbent = candidate(old.rule, train, test, previous);
    if (incumbent.active && (!chosen.active || score(chosen) <= score(incumbent) + PAPER_ADAPTIVE_POLICY.replacementMarginDailyPct)) chosen = incumbent;
  }
  return chosen;
}

/**
 * Each row takes the returns of the next stock, in one random stock order, among rows of the same date and market.
 * No row is dropped when the universe changes by date; a stock present every day keeps one partner, so whole
 * return series still move together. Only a stock alone in its date and market keeps its own returns.
 */
export function paperPlaceboDonors<T extends { experiment: Pick<PaperExperiment, 'symbol' | 'tradingDate' | 'entryObservation'> }>(
  rows: readonly T[], rank: ReadonlyMap<string, number>): T[] {
  const groups = new Map<string, T[]>(), donors = new Map<T, T>();
  for (const row of rows) {
    const key = `${row.experiment.tradingDate}:${row.experiment.entryObservation.market ?? 'UNKNOWN'}`;
    const group = groups.get(key);
    if (group) group.push(row); else groups.set(key, [row]);
  }
  for (const group of groups.values()) {
    const ordered = group.sort((a, b) => (rank.get(a.experiment.symbol) ?? 0) - (rank.get(b.experiment.symbol) ?? 0)
      || a.experiment.symbol.localeCompare(b.experiment.symbol));
    ordered.forEach((row, index) => donors.set(row, ordered[(index + 1) % ordered.length]));
  }
  return rows.map(row => donors.get(row)!);
}

/** Repeats validation after pairing each stock's features with another same-market stock's complete returns. */
function placeboCheck(rows: Row[], candidates: PaperAdaptiveCandidate[], tradingDate: string,
  evaluate: (item: PaperAdaptiveCandidate, source: Row[]) => PaperAdaptiveCandidate): PaperAdaptivePlacebo {
  const passed = candidates.filter(item => item.reason === 'ACTIVE');
  const contenders = candidates.filter(item => sufficient(item.training) && positive(item.training));
  const symbols = [...new Set(rows.map(row => row.experiment.symbol))].sort();
  // A dated seed keeps each day's check reproducible.
  let seed = Number(tradingDate.replace(/-/g, ''));
  const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const counts: number[] = [], beats = passed.map(() => 0);
  for (let run = 0; run < PAPER_PLACEBO_PERMUTATIONS; run++) {
    if (!contenders.length) { counts.push(0); continue; }
    const shuffled = [...symbols];
    for (let index = shuffled.length - 1; index > 0; index--) {
      const swap = Math.floor(random() * (index + 1));
      [shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
    }
    const donors = paperPlaceboDonors(rows, new Map(shuffled.map((symbol, index) => [symbol, index])));
    const permuted = rows.map((row, index) => ({ ...row, returns: donors[index].returns, availableAt: donors[index].availableAt }));
    const shuffledPassed = contenders.map(item => evaluate(item, permuted)).filter(item => item.reason === 'ACTIVE');
    counts.push(shuffledPassed.length);
    // A rule is compared with the best chance pass of the whole run, because it was itself picked among many candidates.
    const best = Math.max(-Infinity, ...shuffledPassed.map(item => item.validation.meanDailyExcessPct!));
    passed.forEach((item, index) => { if (best >= item.validation.meanDailyExcessPct!) beats[index]++; });
  }
  const share = (count: number) => Math.round(1000 * (count + 1) / (counts.length + 1)) / 10;
  const sorted = [...counts].sort((a, b) => a - b);
  return { version: 'symbol-permutation-v1', permutations: counts.length, passedCount: passed.length,
    shuffledMeanPassedCount: Math.round(10 * counts.reduce((sum, value) => sum + value, 0) / counts.length) / 10,
    shuffledHighPassedCount: sorted[Math.ceil(counts.length * 0.95) - 1],
    chancePct: share(counts.filter(count => count >= passed.length).length),
    rules: passed.map((item, index) => ({ feature: item.rule.feature, bucket: item.rule.bucket, horizon: item.rule.horizon,
      chancePct: share(beats[index]) })) };
}

/** Many rules are validated at once, so a pass that shuffled returns also reach is not connected. */
function applyPlaceboGate(candidates: PaperAdaptiveCandidate[], placebo: PaperAdaptivePlacebo | undefined,
  previous: PaperAdaptiveState | undefined): void {
  for (const item of candidates) if (item.active) {
    const retained = previous?.candidates.some(old => old.active && adaptiveRuleId(old.rule) === adaptiveRuleId(item.rule));
    const chance = placebo ? paperPlaceboChance({ placebo }, item.rule) : null;
    if (chance === null || chance > (retained ? PAPER_ACTIVATION_GATE.retainedMaxChancePct : PAPER_ACTIVATION_GATE.maxChancePct)) {
      item.active = false; item.reason = 'PLACEBO_NOT_PASSED';
    }
  }
}

export type PaperValidationWait = { kind: 'DATES'; have: number; need: number; earliestDate: string }
  | { kind: 'CHANCE'; count: number } | { kind: 'NONE' };
/**
 * Why no rule is connected under the placebo gate, and the first trading day one could connect.
 * Assumes one entry date per trading day; a date counts once its next-day close is in, and validation is the newest dates.
 */
export function paperValidationWait(state: PaperAdaptiveState): PaperValidationWait | null {
  if (!state.policy.activationModel || state.candidates.some(item => item.active)) return null;
  const need = PAPER_ACTIVATION_GATE.minimumValidationDates;
  const have = state.horizonSamples?.find(item => item.horizon === 1)?.validationDateCount ?? 0;
  if (have >= need) {
    const count = state.candidates.filter(item => item.reason === 'PLACEBO_NOT_PASSED').length;
    return count ? { kind: 'CHANCE', count } : { kind: 'NONE' };
  }
  const validation = (dates: number) => {
    const window = Math.min(dates, state.policy.windowEntryDates);
    return window - Math.floor(window * state.policy.trainingFraction);
  };
  let extra = 1;
  while (extra < 120 && validation(state.matureDateCount + extra) - validation(state.matureDateCount) < need - have) extra++;
  const lastEntry = addBusinessDaysFromKstDate(previousKrxTradingDay(new Date(`${state.tradingDate}T12:00:00+09:00`)), extra - 1);
  const counted = new Date(`${addBusinessDaysFromKstDate(lastEntry, 1)}T00:00:00Z`);
  counted.setUTCDate(counted.getUTCDate() + 1);
  const day = counted.toISOString().slice(0, 10);
  return { kind: 'DATES', have, need, earliestDate: isKrxTradingDay(day) ? day : addBusinessDaysFromKstDate(day, 1) };
}

export function selectPaperAdaptiveState(previous: PaperAdaptiveState | undefined, experiments: PaperExperiment[], asOf: string,
  observations: PaperObservation[] = [], programs: PaperProgramProposal[] = [], trades?: readonly PaperStrategyTrade[]): PaperAdaptiveState {
  if (!Number.isFinite(Date.parse(asOf))) throw new Error('자율 지표 평가 시각 오류');
  if (previous && Date.parse(previous.evaluatedAt) > Date.parse(asOf)) throw new Error('과거 스냅샷으로 자율 지표 상태를 변경할 수 없습니다.');
  const tradingDate = toKstDateKey(new Date(asOf));
  const frozen = previous?.tradingDate === tradingDate && previous.policy.maturityModel === PAPER_ADAPTIVE_POLICY.maturityModel
    && keys.every(key => previous.candidates.some(item => item.rule.feature === key));
  if (frozen && (previous.exploration?.rules.length || !observations.length)) return structuredClone(previous);
  const cutoffAt = new Date(`${tradingDate}T00:00:00+09:00`).toISOString();
  const excluded = { rebased: 0 }, all = matureRows(experiments, cutoffAt, excluded);
  const dates = [...new Set(all.map(row => row.experiment.tradingDate))].sort()
    .filter(date => !frozen || (previous.windowStartDate !== null && date >= previous.windowStartDate)).slice(-PAPER_ADAPTIVE_POLICY.windowEntryDates);
  const validationStartDate = frozen ? previous.validationStartDate : dates[Math.floor(dates.length * PAPER_ADAPTIVE_POLICY.trainingFraction)] ?? null;
  const rows = all.filter(row => dates.includes(row.experiment.tradingDate));
  const splitMs = validationStartDate ? Date.parse(`${validationStartDate}T00:00:00+09:00`) : Infinity;
  // Each holding period must finish before validation starts; unfinished longer periods cannot erase usable shorter outcomes.
  const train = rows.filter(row => validationStartDate && row.experiment.tradingDate < validationStartDate).flatMap(row => {
    const returns = row.returns.map((value, index) => row.availableAt[index] !== undefined && row.availableAt[index]! < splitMs ? value : undefined);
    return returns.some(value => value !== undefined) ? [{ ...row, returns }] : [];
  });
  const validationRows = (source: Row[]) => source.filter(row => validationStartDate && row.experiment.tradingDate >= validationStartDate);
  const test = validationRows(rows);
  const horizonSamples = horizons.map(horizon => {
    const usable = (source: Row[]) => source.filter(row => row.returns[horizons.indexOf(horizon)] !== undefined);
    const mature = usable(rows), training = usable(train), validation = usable(test);
    const dateCount = (source: Row[]) => new Set(source.map(row => row.experiment.tradingDate)).size;
    return { horizon, matureSampleCount: mature.length, matureDateCount: dateCount(mature),
      trainingSampleCount: training.length, trainingDateCount: dateCount(training),
      validationSampleCount: validation.length, validationDateCount: dateCount(validation) };
  });
  const computed = new Set<string>();
  const compute = (formula: PaperIndicatorFormula) => {
    const id = paperIndicatorFormulaId(formula);
    if (computed.has(id)) return;
    computed.add(id);
    for (const row of rows) {
      const value = paperIndicatorFormulaValue(formula, row.values);
      if (value !== null) row.values[id] = value;
    }
  };
  const forwardRows = (invention: PaperIndicatorInvention, source = rows) => {
    compute(invention.formula);
    const created = Date.parse(invention.createdAt), createdDate = toKstDateKey(new Date(created));
    return source.filter(row => Date.parse(row.experiment.entryAt) > created && row.experiment.tradingDate > createdDate);
  };
  const exploration = (candidates: PaperAdaptiveCandidate[]) => selectPaperShadowExploration({ previous, candidates, observations, asOf, trades,
    value: (observation, feature, invention) => adaptiveFeatureValue(observation, feature, asOf, invention),
    evaluate: rule => candidate(rule, rule.invention ? [] : train, rule.invention ? forwardRows(rule.invention) : test, previous) });
  if (frozen) {
    const state = structuredClone(previous), trials = exploration(state.candidates);
    if (trials) state.exploration = trials;
    return state;
  }
  const candidates = keys.map(feature => chooseFeature(feature, train, test, previous));
  for (const invention of previous?.discovery?.inventions ?? []) {
    candidates.push(candidate({ feature: invention.id, ...invention.rule, invention: structuredClone(invention) },
      [], forwardRows(invention), previous));
  }
  // Measured once per evaluation day before ranking; ranges and holding periods stay chosen on training only.
  const placebo = validationStartDate ? placeboCheck(rows, candidates, tradingDate, (item, source) => candidate(item.rule, train,
    item.rule.invention ? forwardRows(item.rule.invention, source) : validationRows(source), previous, item.training)) : undefined;
  applyPlaceboGate(candidates, placebo, previous);
  rankCandidates(candidates, previous);
  const pairEligibility = new Map<string, boolean>();
  // A one-time same-day policy migration must not spend an existing discovery round's daily budget twice.
  const discovery = previous?.tradingDate === tradingDate && previous.discovery
    ? { discovery: structuredClone(previous.discovery), created: [], retired: [] }
    : discoverPaperIndicators({ previous, asOf, cutoffAt, candidates, programs,
    trainingDates: [...new Set(train.map(row => row.experiment.tradingDate))].sort(),
    sufficientInputs: formula => {
      const inputs = paperIndicatorFormulaOperands(formula).map(operand => operand.feature), pair = inputs.join(':');
      if (pairEligibility.has(pair)) return pairEligibility.get(pair)!;
      const counts = horizons.map(() => 0), dates = horizons.map(() => new Set<string>());
      for (const row of train) if (inputs.every(key => row.values[key] !== undefined)) {
        row.returns.forEach((value, index) => { if (value !== undefined) { counts[index]++; dates[index].add(row.experiment.tradingDate); } });
        if (counts.some((count, index) => count >= PAPER_ADAPTIVE_POLICY.minimumSamples && dates[index].size >= PAPER_ADAPTIVE_POLICY.minimumEntryDates)) break;
      }
      const eligible = counts.some((count, index) => count >= PAPER_ADAPTIVE_POLICY.minimumSamples && dates[index].size >= PAPER_ADAPTIVE_POLICY.minimumEntryDates);
      pairEligibility.set(pair, eligible); return eligible;
    },
    evaluateTraining: formula => { compute(formula); return chooseFormula(formula, train); },
    forwardDateCount: invention => new Set(forwardRows(invention).filter(row => row.values[invention.id] !== undefined
      && row.returns[horizons.indexOf(invention.rule.horizon)] !== undefined)
      .map(row => row.experiment.tradingDate)).size,
  });
  const retiredIds = new Set<string>(discovery.retired.map(item => item.id));
  const retainedCandidates = candidates.filter(item => !retiredIds.has(item.rule.feature));
  for (const invention of discovery.created) retainedCandidates.push(candidate({ feature: invention.id, ...invention.rule,
    invention: structuredClone(invention) }, [], [], previous));
  const changes = [...(previous?.changes ?? [])];
  for (const item of retainedCandidates) {
    const from = previous?.candidates.find(old => old.active && old.rule.feature === item.rule.feature)?.rule ?? null;
    const to = item.active ? item.rule : null;
    if ((from ? adaptiveRuleId(from) : null) !== (to ? adaptiveRuleId(to) : null)) {
      changes.push({ at: asOf, feature: item.rule.feature, from: from ? { ...from } : null, to: to ? { ...to } : null, reason: item.reason });
    }
  }
  for (const invention of discovery.retired) changes.push({ at: asOf, feature: invention.id,
    from: { feature: invention.id, ...invention.rule, invention: structuredClone(invention) }, to: null, reason: 'DISCOVERY_RETIRED' });
  for (const invention of discovery.created) changes.push({ at: asOf, feature: invention.id, from: null,
    to: { feature: invention.id, ...invention.rule, invention: structuredClone(invention) }, reason: 'FORWARD_OBSERVATION' });
  return { policy: { ...PAPER_ADAPTIVE_POLICY }, tradingDate, evaluatedAt: asOf, cutoffAt,
    windowStartDate: dates[0] ?? null, validationStartDate, matureSampleCount: rows.length, matureDateCount: dates.length, horizonSamples,
    ...(excluded.rebased ? { rebasedOutcomeCount: excluded.rebased } : {}),
    candidates: retainedCandidates.sort(rank), discovery: discovery.discovery, changes: changes.slice(-100), exploration: exploration(retainedCandidates),
    ...(placebo ? { placebo } : {}) };
}
