// @responsibility Verify autonomous proposal budgets, chronology, isolation and durable recovery.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../clients/codexResearch.js', async (load) => ({
  ...await load<typeof import('../../clients/codexResearch.js')>(), generateCodexResearch: vi.fn(),
}));
import { CodexResearchError, generateCodexResearch } from '../../clients/codexResearch.js';
import { needsPaperProgramRetry, parsePaperProgramProposals, paperProgramResearchPrompt, queuePaperProgramResearch, readPaperProgramProposals, readPaperProgramResearch } from './paperProgramResearch.js';
import { selectPaperAdaptiveState } from './paperAdaptiveSelection.js';
import { matureAdaptiveSamples } from './paperAdaptiveFixtures.js';

const asOf = '2026-09-18T08:00:00.000Z';
const definition = { title: '가격 힘 대비 거래량', hypothesis: '거래량과 가격 힘의 차이를 연구합니다.', interpretation: '거래량이 크고 RSI 이탈 폭이 작을수록 높습니다.',
  limitation: '하락 중 거래량 증가를 구분하지 못할 수 있습니다.', expression: { op: 'subtract', left: { op: 'feature', key: 'volumeRatio20' }, right: { op: 'abs', value: { op: 'feature', key: 'rsi14' } } } };
const response = JSON.stringify([definition]);
let directory: string;
beforeEach(() => { vi.mocked(generateCodexResearch).mockReset(); directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qmp-program-test-')); });
afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); vi.restoreAllMocks(); });
const state = () => selectPaperAdaptiveState(undefined, matureAdaptiveSamples(), asOf);
const options = () => ({ directory, asOf, marketOpen: false, now: () => '2026-09-18T08:00:10.000Z' });

describe('AI research proposal lifecycle', () => {
  it('replaces one failed legacy provider attempt with Codex, persisting the engine and keeping the day claimed', async () => {
    const target = path.join(directory, 'paper-program-research.json');
    const legacy = { version: 1, attemptedAt: asOf, completedAt: asOf, inputDigest: 'a'.repeat(64), state: 'FAILED',
      failure: 'NO_RESPONSE', message: '이전 공급자 응답 없음', proposals: [], seen: [] };
    fs.writeFileSync(target, JSON.stringify(legacy));
    expect(needsPaperProgramRetry(asOf, directory)).toBe(true);
    vi.mocked(generateCodexResearch).mockImplementationOnce(async () => {
      expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toMatchObject({ provider: 'codex', state: 'RUNNING' });
      return { raw: response, model: 'codex-cli/test' };
    });
    await queuePaperProgramResearch(state(), options());
    await queuePaperProgramResearch(state(), options());
    expect(generateCodexResearch).toHaveBeenCalledOnce();
    expect(readPaperProgramProposals(directory)[0]).toMatchObject({ model: 'codex-cli/test', formula: { title: definition.title } });
    expect(needsPaperProgramRetry(asOf, directory)).toBe(false);
    expect(needsPaperProgramRetry('2026-09-19T08:00:00Z', directory)).toBe(false);
    for (const patch of [{ provider: 'codex' }, { state: 'RUNNING' }, { failure: 'INVALID_OUTPUT' }, { state: 'READY' }]) {
      fs.writeFileSync(target, JSON.stringify({ ...legacy, ...patch }));
      expect(needsPaperProgramRetry(asOf, directory)).toBe(false);
      await queuePaperProgramResearch(state(), options());
    }
    expect(generateCodexResearch).toHaveBeenCalledOnce();
  });
  it('recovers an unstructured format failure once without accepting arbitrary envelopes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const target = path.join(directory, 'paper-program-research.json');
    fs.writeFileSync(target, JSON.stringify({ version: 1, provider: 'codex', state: 'FAILED', failure: 'INVALID_FORMAT',
      attemptedAt: asOf, completedAt: asOf, inputDigest: 'a'.repeat(64), message: '형식 검사 실패', proposals: [], seen: [] }));
    expect(needsPaperProgramRetry(asOf, directory)).toBe(true);
    const wrapped = JSON.stringify({ proposals: [definition] });
    expect(parsePaperProgramProposals(wrapped).programs[0].title).toBe(definition.title);
    expect(() => parsePaperProgramProposals(JSON.stringify({ proposals: [definition], extra: true }))).toThrow();
    vi.mocked(generateCodexResearch).mockResolvedValueOnce({ raw: 'bad json', model: 'codex-cli/test' });
    await queuePaperProgramResearch(state(), options());
    await queuePaperProgramResearch(state(), options());
    expect(generateCodexResearch).toHaveBeenCalledOnce();
    expect(needsPaperProgramRetry(asOf, directory)).toBe(false);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toMatchObject({ structured: true, state: 'FAILED', failure: 'INVALID_FORMAT' });
  });
  it('keeps only safe error details and retries a failed Codex run on the next KST date', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(generateCodexResearch).mockRejectedValueOnce(new CodexResearchError('Codex ChatGPT 로그인 확인 필요'));
    await queuePaperProgramResearch(state(), options());
    await queuePaperProgramResearch(state(), options());
    expect(generateCodexResearch).toHaveBeenCalledOnce();
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ failure: 'AI_ERROR', failureDetail: 'Codex ChatGPT 로그인 확인 필요' });
    expect(needsPaperProgramRetry('2026-09-18T14:59:59Z', directory)).toBe(false);
    expect(needsPaperProgramRetry('2026-09-18T15:00:00Z', directory)).toBe(true);
  });
  it('aborts the background CLI after 120 seconds and blocks retries across a restart that day', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.mocked(generateCodexResearch).mockImplementationOnce(() => new Promise(() => {}));
      const work = queuePaperProgramResearch(state(), options());
      const signal = vi.mocked(generateCodexResearch).mock.calls[0][1];
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(120_000); await work;
      expect(signal.aborted).toBe(true);
      expect(readPaperProgramResearch(undefined, directory).failure).toBe('TIMEOUT');
      expect(needsPaperProgramRetry(asOf, directory)).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it('accepts strict JSON proposals and rejects oversized or executable outputs', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(parsePaperProgramProposals('```json\n' + response + '\n```')).toMatchObject({ programs: [{ title: definition.title }], rejectedCount: 0 });
    for (const raw of ['function x() {}', '{}', 'x'.repeat(30_001), JSON.stringify([{ ...definition, expression: { op: 'require', module: 'fs' } }])]) {
      expect(() => parsePaperProgramProposals(raw)).toThrow();
    }
  });
  it('keeps candidates that pass their own check and drops the rest up to the daily limit', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const executable = { ...definition, expression: { op: 'require', module: 'fs' } };
    expect(parsePaperProgramProposals(JSON.stringify([executable, definition]))).toMatchObject({ programs: [{ title: definition.title }], rejectedCount: 1 });
    const second = { ...definition, title: '두 번째 가설', expression: { op: 'negate', value: definition.expression } };
    const third = { ...definition, title: '세 번째 가설', expression: { op: 'abs', value: definition.expression } };
    const limited = parsePaperProgramProposals(JSON.stringify([definition, second, third]));
    expect(limited.programs.map(item => item.title)).toEqual([definition.title, second.title]);
    expect(limited.rejectedCount).toBe(1);
  });
  it('does not expose validation returns, individual IDs or transactions in prompts', () => {
    const adaptive = state();
    adaptive.candidates[0].validation.meanNetReturnPct = 987654321;
    adaptive.candidates[0].validation.experimentIds = ['validation-secret'];
    const prompt = paperProgramResearchPrompt(adaptive, []);
    expect(prompt).not.toContain('987654321'); expect(prompt).not.toContain('validation-secret');
    expect(prompt).not.toContain(adaptive.candidates[0].training.experimentIds![0]);
    expect(prompt).toContain('학습 구간 집계');
    expect(prompt).not.toContain('condition>0');
    expect(prompt).toContain('꺾쇠 기호');
    expect(prompt).toContain('[{"title":"…","hypothesis":"…","interpretation":"…","limitation":"…","expression":노드}]');
    expect(prompt).toContain('키를 번역하면 후보가 제외됩니다');
  });
  it('claims before generation, coalesces overlap and persists the daily limit across callers', async () => {
    let finish!: (value: string) => void;
    const generate = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const work = queuePaperProgramResearch(state(), { ...options(), generate });
    expect(readPaperProgramResearch(undefined, directory).state).toBe('RUNNING');
    expect(queuePaperProgramResearch(state(), { ...options(), generate })).toBe(work);
    finish(response); await work;
    await queuePaperProgramResearch(state(), { ...options(), generate });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ state: 'READY', proposals: [{ registered: false }] });
    expect(readPaperProgramProposals(directory)[0].generatedAt).toBe('2026-09-18T08:00:10.000Z');
  });
  it('skips market hours, empty training and unchanged successful inputs on later days', async () => {
    const generate = vi.fn(async () => response);
    await queuePaperProgramResearch(state(), { ...options(), marketOpen: true, generate });
    await queuePaperProgramResearch(selectPaperAdaptiveState(undefined, [], asOf), { ...options(), generate });
    expect(generate).not.toHaveBeenCalled();
    await queuePaperProgramResearch(state(), { ...options(), generate });
    await queuePaperProgramResearch(state(), { ...options(), asOf: '2026-09-19T08:00:00Z', generate });
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it('reports failures without fabricating candidates, then retries on a later date', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const generate = vi.fn(async () => null as string | null);
    await queuePaperProgramResearch(state(), { ...options(), generate });
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ state: 'FAILED', failure: 'NO_RESPONSE',
      message: expect.stringContaining('AI 응답 없음') });
    expect(readPaperProgramProposals(directory)).toEqual([]);
    await queuePaperProgramResearch(state(), { ...options(), generate });
    expect(generate).toHaveBeenCalledTimes(1);
    generate.mockResolvedValue(response);
    await queuePaperProgramResearch(state(), { ...options(), asOf: '2026-09-19T08:00:00Z', now: () => '2026-09-19T08:00:10Z', generate });
    expect(generate).toHaveBeenCalledTimes(2); expect(readPaperProgramResearch(undefined, directory).state).toBe('READY');
    expect(readPaperProgramResearch(undefined, directory)).not.toHaveProperty('failure');
  });
  it.each([
    ['TIMEOUT', () => new Promise<string | null>(() => {})],
    ['AI_ERROR', async () => { throw new Error('503 unavailable'); }],
  ] as const)('records a %s failure as its cause', async (failure, impl) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const work = queuePaperProgramResearch(state(), { ...options(), generate: vi.fn(impl) });
      await vi.advanceTimersByTimeAsync(120_000); await work;
    } finally { vi.useRealTimers(); }
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ state: 'FAILED', failure });
  });
  it('reports a failed write as a storage error instead of the stale or running state', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = fs.renameSync, generate = vi.fn(async () => response);
    const full = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
    // The claim is written, then the disk fills before the finished round is saved.
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(real).mockImplementation(full);
    await queuePaperProgramResearch(state(), { ...options(), generate });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ state: 'FAILED', failure: 'STORAGE', attemptedAt: asOf });
    // A claim that cannot be written stops before any AI call.
    await queuePaperProgramResearch(state(), { ...options(), asOf: '2026-09-19T08:00:00Z', now: () => '2026-09-19T08:00:10Z', generate });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ failure: 'STORAGE', attemptedAt: '2026-09-19T08:00:00Z' });
    vi.mocked(fs.renameSync).mockImplementation(real);
    await queuePaperProgramResearch(state(), { ...options(), asOf: '2026-09-20T08:00:00Z', now: () => '2026-09-20T08:00:10Z', generate });
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ state: 'READY' });
    expect(readPaperProgramResearch(undefined, directory)).not.toHaveProperty('failure');
  });
  it('reports a round left running by a restart as interrupted', () => {
    fs.writeFileSync(path.join(directory, 'paper-program-research.json'), JSON.stringify({ version: 1, attemptedAt: asOf, completedAt: null,
      inputDigest: 'a'.repeat(64), state: 'RUNNING', message: 'AI가 가설과 계산 절차를 작성 중입니다.', proposals: [], seen: [] }));
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ state: 'FAILED', failure: 'INTERRUPTED',
      message: expect.stringContaining('서버 재시작으로 중단') });
  });
  it('feeds training rejection back into the next research attempt without reusing the same program', async () => {
    const adaptive = state(), generate = vi.fn(async (_prompt: string) => response);
    await queuePaperProgramResearch(adaptive, { ...options(), generate });
    const proposal = readPaperProgramProposals(directory)[0];
    const id = `invented:program:${proposal.formula.digest}` as const;
    adaptive.discovery!.programAttemptedIds = [id];
    adaptive.discovery!.programReviews = [{ id, at: asOf, status: 'NO_TRAINING_EDGE', sampleCount: 20, dateCount: 4, meanDailyExcessPct: -0.25 }];
    await queuePaperProgramResearch(adaptive, { ...options(), asOf: '2026-09-19T08:00:00Z', now: () => '2026-09-19T08:00:10Z', generate });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1][0]).toContain('NO_TRAINING_EDGE');
    expect(readPaperProgramProposals(directory)).toHaveLength(1);
    expect(readPaperProgramResearch(adaptive, directory).proposals[0]).toMatchObject({ registered: false, evaluated: true });
  });
  it('stores the passing candidate of a mixed reply and reports a reply whose every candidate fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const executable = { ...definition, expression: { op: 'require', module: 'fs' } }, adaptive = state();
    const generate = vi.fn(async () => JSON.stringify([executable, definition]));
    await queuePaperProgramResearch(adaptive, { ...options(), generate });
    expect(readPaperProgramProposals(directory)).toHaveLength(1);
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ state: 'READY',
      message: expect.stringContaining('계산 검사 통과 1개 · 제외 1개(첫 사유: 허용되지 않은 연산 require)') });
    expect(readPaperProgramResearch(undefined, directory).failureDetail).toBeUndefined();
    adaptive.candidates[0].training.meanNetReturnPct! += 1;
    generate.mockResolvedValue(JSON.stringify([executable]));
    await queuePaperProgramResearch(adaptive, { ...options(), asOf: '2026-09-19T08:00:00Z', now: () => '2026-09-19T08:00:10Z', generate });
    expect(readPaperProgramProposals(directory)).toHaveLength(1);
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ state: 'FAILED', failure: 'INVALID_OUTPUT',
      failureDetail: '허용되지 않은 연산 require', message: expect.stringContaining('첫 사유: 허용되지 않은 연산 require') });
  });
  it('keeps previous candidates when a new generation fails and blocks corrupted files', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const generate = vi.fn(async () => response), adaptive = state();
    await queuePaperProgramResearch(adaptive, { ...options(), generate });
    adaptive.candidates[0].training.meanNetReturnPct! += 1;
    generate.mockResolvedValue('bad json');
    await queuePaperProgramResearch(adaptive, { ...options(), asOf: '2026-09-19T08:00:00Z', now: () => '2026-09-19T08:00:10Z', generate });
    expect(readPaperProgramProposals(directory)).toHaveLength(1);
    expect(readPaperProgramResearch(undefined, directory).failure).toBe('INVALID_FORMAT');
    const target = path.join(directory, 'paper-program-research.json'); fs.writeFileSync(target, '{broken');
    await queuePaperProgramResearch(adaptive, { ...options(), asOf: '2026-09-20T08:00:00Z', generate });
    expect(generate).toHaveBeenCalledTimes(2); expect(fs.readFileSync(target, 'utf8')).toBe('{broken');
    expect(readPaperProgramProposals(directory)).toEqual([]);
    expect(readPaperProgramResearch(undefined, directory)).toMatchObject({ state: 'FAILED', failure: 'STORAGE' });
  });
});
