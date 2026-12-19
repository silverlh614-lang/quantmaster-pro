// @responsibility Generate research formulas in an isolated read-only Codex process.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PAPER_FEATURES } from '../../src/types/paperObservationFeatures.js';
import { PAPER_PROGRAM_LIMITS } from '../../src/types/paperIndicatorProgram.js';

// Closed JSON grammar for the same expression tree that QMP independently validates before storage.
const object = (properties: Record<string, unknown>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const choices = (...values: string[]) => ({ type: 'string', enum: values });
const node = { $ref: '#/$defs/node' };
const text = { type: 'string' };
const schema = {
  ...object({ proposals: { type: 'array', minItems: 1, maxItems: PAPER_PROGRAM_LIMITS.dailyProposals,
    items: object({ title: text, hypothesis: text, interpretation: text, limitation: text, expression: node }) } }),
  $defs: { node: { anyOf: [
    object({ op: choices('feature'), key: choices(...Object.keys(PAPER_FEATURES)) }),
    object({ op: choices('constant'), value: { type: 'number' } }),
    object({ op: choices('abs', 'negate'), value: node }),
    object({ op: choices('add', 'subtract', 'multiply', 'divide', 'min', 'max', 'mean'), left: node, right: node }),
    object({ op: choices('ifPositive'), condition: node, positive: node, otherwise: node }),
  ] } },
};

function executable() {
  if (process.platform !== 'win32') return 'codex';
  // The scheduled task does not inherit desktop PATH changes. Launch the native binary, never a .cmd shell.
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const root = path.join(roaming, 'npm', 'node_modules', '@openai', 'codex');
  const vendor = path.join('vendor', arch + '-pc-windows-msvc');
  const native = path.join(root, 'node_modules', '@openai', 'codex-win32-' + process.arch, vendor);
  const candidates = [native, path.join(root, vendor)].flatMap(dir =>
    ['bin', 'codex'].map(sub => path.join(dir, sub, 'codex.exe')));
  const binary = candidates.find(file => path.isAbsolute(file) && fs.existsSync(file));
  if (!binary) throw new CodexResearchError('Codex CLI 설치 경로 확인 필요');
  return binary;
}

// Never inherit QMP .env, API keys, NODE_OPTIONS, session identifiers or project configuration.
const allowedEnv = /^(userprofile|home|appdata|localappdata|systemroot|windir|temp|tmp|path|pathext|comspec|programdata|username|homedrive|homepath)$/i;
const args = ['exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--sandbox', 'read-only',
  '--disable', 'shell_tool', '--disable', 'apps', '--disable', 'plugins', '--disable', 'multi_agent',
  '-c', 'forced_login_method="chatgpt"', '-c', 'web_search="disabled"', '-c', 'model_reasoning_effort="low"',
  '-c', 'approval_policy="never"', '--color', 'never', '--output-schema', 'schema.json', '--output-last-message', 'answer.json', '-'];

export class CodexResearchError extends Error {}
export async function generateCodexResearch(prompt: string, signal: AbortSignal): Promise<{ raw: string; model: string }> {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) throw new CodexResearchError('테스트 환경에서 외부 생성 차단');
  const bin = executable();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowedEnv.test(key)));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qmp-codex-'));
  const schemaFile = path.join(cwd, 'schema.json'), answerFile = path.join(cwd, 'answer.json');
  try {
    fs.writeFileSync(schemaFile, JSON.stringify(schema), { flag: 'wx', mode: 0o600 });
    return await new Promise<{ raw: string; model: string }>((resolve, reject) => {
      const child = execFile(bin, args, { env, cwd, signal, windowsHide: true, shell: false, encoding: 'utf8',
        killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
        // The CLI can echo the entire request on stderr. Never log it or the raw process error.
        if (error) {
          const reason = error.code === 'ENOENT' ? 'Codex CLI 설치 경로 확인 필요'
            : /not logged in|login required|codex login|unauthorized|authentication failed/i.test(stderr) ? 'Codex ChatGPT 로그인 확인 필요'
            : /usage limit|quota exceeded|rate limit|too many requests/i.test(stderr) ? 'Codex 사용 한도 확인 필요'
            : 'Codex 실행 또는 연결 확인 필요';
          return reject(new CodexResearchError(reason));
        }
        const model = /^model: ([\w.-]{1,64})\s*$/m.exec(stderr)?.[1] ?? 'default';
        try {
          const stat = fs.lstatSync(answerFile);
          if (!stat.isFile() || stat.size > 120_000) throw new Error('invalid answer size');
          const raw = fs.readFileSync(answerFile, 'utf8').trim();
          resolve({ raw, model: 'codex-cli/' + model });
        } catch {
          reject(new CodexResearchError('Codex 응답 파일 확인 필요'));
        }
      });
      child.stdin?.once('error', () => {
        child.kill('SIGKILL');
        reject(new CodexResearchError('Codex 입력 전달 실패'));
      });
      child.stdin?.end(prompt, 'utf8');
    });
  } finally {
    // Remove only the two private files created for this call, including on timeout.
    try {
      for (const file of [answerFile, schemaFile]) fs.rmSync(file, { force: true });
      fs.rmdirSync(cwd);
    } catch (error) {
      console.warn('[PaperProgramResearch] 임시 폴더 정리 보류', error instanceof Error ? error.name : 'unknown');
    }
  }
}
