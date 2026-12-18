#!/usr/bin/env node
// Read-only cross-version capability matrix for all installed TIA Portal versions.
// Calls the bridge's compat_report action directly (no Portal instance started),
// then prints a compact V16..V21 diff. Never modifies a project.
// Usage: node scripts/compat-matrix.mjs [V16 V17 V20 V21]
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(ROOT, 'server', 'bridge', 'OpennessBridge.ps1');
const PS = process.env.TIA_POWERSHELL || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const VERS = process.argv.slice(2).length ? process.argv.slice(2) : ['V16', 'V17', 'V20', 'V21'];

function report(ver) {
  return new Promise((resolve) => {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', BRIDGE, '-Action', 'compat_report', '-ParamsJson', '{}', '-Version', ver, '-Mode', 'headless'];
    const c = spawn(PS, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, TIA_PARAMS_JSON: '{}' } });
    let out = '', err = '';
    const t = setTimeout(() => c.kill(), 180000);
    c.stdout.on('data', b => { out += b.toString('utf8'); });
    c.stderr.on('data', b => { err += b.toString('utf8'); });
    c.on('close', code => {
      clearTimeout(t);
      const line = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop();
      let j = null;
      try { j = JSON.parse(line); } catch { }
      resolve({ ver, exit: code, ok: !!(j && j.ok), data: j?.data || null,
        error: j?.error?.message || (j ? null : (err.slice(-400) || 'no JSON')), stderr: err.slice(-600) });
    });
    c.on('error', e => { clearTimeout(t); resolve({ ver, ok: false, error: e.message }); });
  });
}

const all = [];
for (const v of VERS) {
  process.stdout.write(`\n=== ${v} ===\n`);
  const r = await report(v);
  all.push(r);
  if (!r.ok || !r.data) { process.stdout.write(`FAIL: ${r.error}\n${r.stderr || ''}\n`); continue; }
  const d = r.data;
  process.stdout.write(`api=${d.selectedApi} modular=${d.modular} fileVersion=${d.fileVersion}\n`);
  process.stdout.write(`hasHardwareCatalog=${d.hasHardwareCatalog} modeValues=${JSON.stringify(d.tiaPortalModeValues)}\n`);
  const missing = Object.entries(d.types).filter(([, v]) => !v).map(([k]) => k);
  process.stdout.write(`types present: ${Object.values(d.types).filter(Boolean).length}/${Object.keys(d.types).length}`);
  if (missing.length) process.stdout.write(`  missing=${missing.join(', ')}`);
  process.stdout.write('\n');
  for (const [k, sigs] of Object.entries(d.methodSignatures)) {
    process.stdout.write(`  ${k}: ${sigs.length ? sigs.join(' | ') : '(type/method absent)'}\n`);
  }
  if (d.exportSignatures.length) process.stdout.write(`  Export: ${d.exportSignatures.slice(0, 3).join(' ; ')}\n`);
  process.stdout.write(`  assemblies(${d.assemblies.length}): ${d.assemblies.slice(0, 12).join(', ')}\n`);
  process.stdout.write(`  groups: ${JSON.stringify(d.opennessGroups)}\n`);
}

// Cross-version diff on the fields the bridge depends on.
process.stdout.write('\n==== CROSS-VERSION DIFF ====\n');
const keys = new Set();
for (const r of all) if (r.data) Object.keys(r.data.types).forEach(k => keys.add(k));
for (const k of keys) {
  const vals = all.map(r => r.ok && r.data ? (r.data.types[k] ? 'Y' : '-') : '?');
  if (new Set(vals).size > 1) process.stdout.write(`  ${k}: ${vals.join(' ')}\n`);
}
for (const s of ['Projects.Create', 'Projects.Open', 'Devices.CreateWithItem', 'Blocks.Import', 'ExternalSources.CreateFromFile', 'PlcExternalSource.GenerateBlocksFromSource']) {
  const sets = all.map(r => r.ok && r.data ? [...(r.data.methodSignatures[s] || [])].sort().join('|') : '?');
  if (new Set(sets).size > 1) process.stdout.write(`  SIG ${s} differs across versions\n`);
}
process.stdout.write(`versions: ${VERS.join(' ')}\n`);
const outFile = path.join(ROOT, 'output', 'compat-matrix.json');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(all, null, 2), 'utf8');
process.stdout.write(`saved: ${outFile}\n`);
