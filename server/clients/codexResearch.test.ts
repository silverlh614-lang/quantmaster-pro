// @responsibility Verify Codex subprocess isolation, response provenance and safe failure messages.
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile: exec }));
import { generateCodexResearch } from './codexResearch.js';

const input = '학습 집계 "data" & %TEST%';
const controller = new AbortController();
const send = () => generateCodexResearch(input, controller.signal);
beforeEach(() => {
  exec.mockReset();
  vi.stubEnv('VITEST', undefined);
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('KIS_APP_SECRET', 'private');
  vi.stubEnv('OPENAI_API_KEY', 'private');
  vi.stubEnv('NODE_OPTIONS', '--trace-warnings');
  if (process.platform === 'win32') vi.spyOn(fs, 'existsSync').mockReturnValue(true);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('Codex proposal runner', () => {
  it('uses an empty directory, bounded read-only CLI, clean environment and stdin', async () => {
    const end = vi.fn();
    exec.mockImplementation((bin, args, opts, done) => {
      expect(bin).toMatch(/codex(\.exe)?$/);
      expect(args).toEqual(expect.arrayContaining(['exec', '--sandbox', 'read-only', '--ephemeral', '--ignore-user-config',
        'shell_tool', 'plugins', 'apps', 'multi_agent', 'web_search="disabled"', 'forced_login_method="chatgpt"']));
      expect(args.at(-1)).toBe('-');
      expect(args).not.toContain(input);
      expect(opts).toMatchObject({ shell: false, windowsHide: true, signal: controller.signal });
      expect(fs.readdirSync(opts.cwd)).toEqual([]);
      for (const key of ['KIS_APP_SECRET', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'PERSIST_DATA_DIR']) expect(opts.env).not.toHaveProperty(key);
      queueMicrotask(() => done(null, '[]\n', 'model: test-model\nprivate'));
      return { stdin: { once: vi.fn(), end } };
    });
    await expect(send()).resolves.toEqual({ raw: '[]', model: 'codex-cli/test-model' });
    expect(end).toHaveBeenCalledExactlyOnceWith(input, 'utf8');
    vi.restoreAllMocks();
    expect(fs.existsSync(exec.mock.calls[0][2].cwd)).toBe(false);
  });
  it.each([['not logged in', '로그인'], ['usage limit', '사용 한도'], ['other', '실행 또는 연결']])(
    'never exposes stderr or partial responses when the process fails (%s)', async (error, reason) => {
      exec.mockImplementation((_bin, _args, _opts, done) => {
        queueMicrotask(() => done(new Error('private'), '[]', 'private ' + error));
        return {};
      });
      const failure = await send().catch((err: Error) => err.message);
      expect(failure).toContain(reason);
      expect(failure).not.toContain('private');
    });
  it('blocks accidental real calls from test processes', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    await expect(send()).rejects.toThrow('외부 생성 차단');
    expect(exec).not.toHaveBeenCalled();
  });
});
