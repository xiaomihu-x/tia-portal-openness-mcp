#!/usr/bin/env node
// Discover every installed TIA Portal version (via tia_probe_environment) and
// run the complete interface verification suite against each one, then print a
// consolidated matrix. Intended for V16..V21 compatibility regression.
//
//   node scripts/verify-all-versions.mjs            # all detected versions
//   node scripts/verify-all-versions.mjs V17 V20    # selected versions only
//
// Set TIA_KEEP=1 to skip cleaning the per-version demo project folder.
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const DIR = process.env.TIA_DIR || 'D:\\TIA_Test_Projects';
const MODE = process.env.TIA_MODE || 'headless';
const CPU_TID = process.env.TIA_CPU_TID || 'OrderNumber:6ES7 511-1AK02-0AB0/V2.8';
// HardwareCatalog was introduced in V18/V19-era Openness; confirmed absent on
// V16 and V17, present on V20 and V21 by scripts/compat-matrix.mjs.
const NO_CATALOG = new Set((process.env.TIA_NO_CATALOG_VERSIONS || 'V16,V17').split(',').map(s => s.trim()));

function run(cmd, args, env, timeoutMs = 1200000) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t0 = Date.now();
    const timer = setTimeout(() => { c.kill(); }, timeoutMs);
    c.stdout.on('data', b => { out += b.toString('utf8'); });
    c.stderr.on('data', b => { err += b.toString('utf8'); });
    c.on('close', code => {
      clearTimeout(timer);
      resolve({ code, out, err, sec: ((Date.now() - t0) / 1000).toFixed(1) });
    });
    c.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: String(e), sec: '0' }); });
  });
}

// Minimal MCP stdio client used only for environment discovery.
function probe() {
  return new Promise((resolve, reject) => {
    const c = spawn(NODE, [path.join(ROOT, 'server', 'bin', 'entry.mjs')],
      { cwd: ROOT, env: { ...process.env, TIA_MOCK: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    c.stdout.on('data', b => {
      buf += b.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) {
          c.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
          c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
            params: { name: 'tia_probe_environment', arguments: {} } }) + '\n');
        }
        if (m.id === 2) { c.kill(); try { resolve(JSON.parse(m.result.content[0].text)); } catch (e) { reject(e); } }
      }
    });
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-all', version: '1' } } }) + '\n');
    setTimeout(() => { c.kill(); reject(new Error('probe timeout')); }, 120000);
  });
}

const requested = process.argv.slice(2).map(s => s.toUpperCase());
const env = await probe();
const detected = (env.installations || []).map(i => i.version).sort((a, b) => parseInt(a.slice(1)) - parseInt(b.slice(1)));
const versions = requested.length ? requested : detected;
process.stdout.write(`Detected installed versions: ${detected.join(', ')}\n`);
process.stdout.write(`Verifying: ${versions.join(', ')}\n`);

const suites = [
  { key: 'workflow', script: 'scripts/verify-workflow.mjs', tag: 'WORKFLOW RESULT' },
  { key: 'interfaces', script: 'scripts/verify-interfaces.mjs', tag: 'INTERFACES RESULT' },
  { key: 'supplemental', script: 'scripts/verify-interfaces2.mjs', tag: 'SUPPLEMENTAL RESULT' },
  { key: 'blockops', script: 'scripts/verify-blockops.mjs', tag: 'BLOCKOPS RESULT' },
];

const summary = [];
for (const ver of versions) {
  const num = parseInt(ver.slice(1), 10);
  const name = `WorkBuddyCompatV${num}`;
  const ext = `ap${num}`;
  const proj = `${DIR}\\${name}\\${name}.${ext}`;
  const outdir = `${DIR}\\exports_v${num}`;
  const tpl = `${outdir}\\FB_Motor.xml`;
  const folder = path.join(DIR, name);
  if (process.env.TIA_KEEP !== '1' && fs.existsSync(folder)) {
    if (!/^WorkBuddyCompatV\d+$/.test(path.basename(folder))) {
      throw new Error(`refuse to clean unexpected folder: ${folder}`);
    }
    fs.rmSync(folder, { recursive: true, force: true });
  }
  fs.mkdirSync(outdir, { recursive: true });

  const common = {
    TIA_VER: ver, TIA_MODE: MODE, TIA_DIR: DIR, TIA_NAME: name, TIA_EXT: ext,
    TIA_PROJ: proj, TIA_FOLDER: DIR, TIA_CPU_TID: CPU_TID, TIA_OUTDIR: outdir,
    TIA_TPL: tpl, TIA_NO_CATALOG: NO_CATALOG.has(ver) ? '1' : '', TIA_MOCK: '',
  };
  const row = { version: ver, project: proj, suites: {} };
  process.stdout.write(`\n############ ${ver} ############\n`);
  for (const s of suites) {
    process.stdout.write(`\n--- ${ver} / ${s.key} ---\n`);
    const r = await run(NODE, [path.join(ROOT, s.script)], common);
    const m = r.out.match(new RegExp(`${s.tag.replace(/ /g, '\\s+')}:\\s*(\\d+)\\/(\\d+)\\s+passed`));
    const fails = r.out.split('\n').filter(l => l.includes('[FAIL]'));
    const passed = m ? +m[1] : 0, total = m ? +m[2] : 0;
    row.suites[s.key] = { passed, total, exit: r.code, sec: r.sec, fails: fails.slice(0, 12) };
    // Bridge diagnostics (stderr) are essential when a version-specific
    // Openness handshake fails; keep them per suite for post-mortem analysis.
    const errFile = path.join(ROOT, 'output', `verify_${ver}_${s.key}.stderr.log`);
    fs.mkdirSync(path.dirname(errFile), { recursive: true });
    fs.writeFileSync(errFile, r.err, 'utf8');
    process.stdout.write(r.out.slice(-6000));
    if (fails.length) process.stdout.write(`FAIL LINES:\n${fails.join('\n')}\n`);
    if (!m) process.stdout.write(`NO RESULT LINE (exit ${r.code}). stderr tail: ${r.err.slice(-800)}\n`);
    if (r.code !== 0) process.stdout.write(`[runner] suite ${s.key} exited ${r.code}\n`);
  }
  const p = Object.values(row.suites).reduce((a, s) => a + s.passed, 0);
  const t = Object.values(row.suites).reduce((a, s) => a + s.total, 0);
  row.total = { passed: p, total: t };
  process.stdout.write(`\n==== ${ver}: ${p}/${t} assertions passed ====\n`);
  summary.push(row);
}

// smoke is version-independent: run once at the end.
process.stdout.write('\n--- smoke (version independent) ---\n');
const smoke = await run(NODE, [path.join(ROOT, 'tests', 'smoke.mjs')], { TIA_MOCK: '' });
const smokeLine = smoke.out.split('\n').find(l => /\d+\/\d+/.test(l) && /pass|PASS|ok|OK/i.test(l)) || smoke.out.slice(-500);
process.stdout.write(smoke.out.slice(-1500) + '\n');

process.stdout.write('\n\n================ FINAL MATRIX ================\n');
for (const r of summary) {
  const cells = Object.entries(r.suites).map(([k, v]) => `${k}=${v.passed}/${v.total}`).join('  ');
  process.stdout.write(`${r.version.padEnd(5)} ${String(r.total.passed).padStart(3)}/${r.total.total}   ${cells}\n`);
}
process.stdout.write(`smoke: ${smokeLine.trim()}\n`);
const outFile = path.join(ROOT, 'output', 'verify-all-versions.json');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify({ detected, versions, smoke: { exit: smoke.code, line: smokeLine }, summary }, null, 2), 'utf8');
process.stdout.write(`saved: ${outFile}\n`);
const failed = summary.filter(r => r.total.passed !== r.total.total);
process.exit(failed.length || smoke.code !== 0 ? 1 : 0);
