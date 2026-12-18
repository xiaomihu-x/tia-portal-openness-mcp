// Spawns the PowerShell Openness bridge as a child process and parses the single
// JSON line it writes to stdout. All server diagnostics go to stderr so the
// MCP stdio protocol stream is never polluted.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOCK, mockCall } from './mock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.resolve(__dirname, '..', 'bridge', 'OpennessBridge.ps1');
const PS = process.env.TIA_POWERSHELL ||
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

function log(msg) { process.stderr.write(`[tia-server] ${msg}\n`); }

export async function callBridge(action, params = {}, opts = {}) {
  if (MOCK) {
    log(`MOCK call ${action}`);
    const r = mockCall(action, params);
    if (!r.ok) throw Object.assign(new Error(r.error.message), { bridgeResult: r });
    return r;
  }

  // Windows PowerShell 5.1's -File argument parsing mangles backslashes in
  // quoted JSON (D:\dir\x.xml -> D://dir//x.xml). V16 Openness rejects such a
  // path with "path cannot be a specific path". Pass the payload via env var
  // (no command-line parsing) and keep -ParamsJson only as a fallback.
  const paramsJson = JSON.stringify(params);
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', BRIDGE,
    '-Action', action,
    '-ParamsJson', '{}',
    '-Version', opts.version || 'auto',
    '-Mode', opts.mode || 'attach',
  ];
  const childEnv = { ...process.env, TIA_PARAMS_JSON: paramsJson };

  log(`spawn bridge: ${action} (version=${opts.version || 'auto'} mode=${opts.mode || 'attach'})`);

  const result = await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(PS, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: childEnv });
    } catch (e) {
      reject(new Error(`无法启动 PowerShell (${PS}): ${e.message}`));
      return;
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Openness 桥接超时（${opts.timeout || 600000}ms）：${action}`));
    }, opts.timeout || 600000);

    child.stdout.on('data', (b) => { out += b.toString('utf8'); });
    child.stderr.on('data', (b) => {
      const s = b.toString('utf8');
      err += s;
      process.stderr.write(`[bridge] ${s}`);
    });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`桥接进程错误: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) {
        reject(new Error(`桥接未返回 JSON（exit ${code}）。stderr: ${err.slice(-800)}`));
        return;
      }
      const last = lines[lines.length - 1];
      let parsed;
      try { parsed = JSON.parse(last); }
      catch { reject(new Error(`桥接输出非 JSON: ${last.slice(0, 300)}`)); return; }
      resolve(parsed);
    });
  });

  if (!result.ok) {
    const e = new Error(result.error?.message || 'Openness 操作失败');
    e.kind = result.error?.kind;
    e.bridgeResult = result;
    throw e;
  }
  return result;
}
