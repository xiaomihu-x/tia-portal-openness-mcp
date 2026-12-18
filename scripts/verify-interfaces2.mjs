#!/usr/bin/env node
// 补充验证：环境探测/实例/项目/设备类型/设备列表/关闭项目 + 确认门
import { spawn } from 'node:child_process';
import path from 'node:path';
const NODE = process.execPath, ENTRY = path.resolve('server/bin/entry.mjs');
const VER = process.env.TIA_VER || 'V21', MODE = process.env.TIA_MODE || 'headless';
const PROJ = process.env.TIA_PROJ || 'D:\\TIA_Test_Projects\\WorkBuddyDemo\\WorkBuddyDemo.ap21';
// V16 has no HardwareCatalog: expect a clear "not supported" error instead of ok.
const NO_CATALOG = process.env.TIA_NO_CATALOG === '1';

const child = spawn(NODE, [ENTRY], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TIA_MOCK: '' } });
let id = 0, buf = ''; const pending = new Map();
child.stdout.on('data', (b) => { buf += b.toString('utf8'); let nl; while ((nl = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (!line) continue; let m; try { m = JSON.parse(line); } catch { continue; } if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } });
child.stderr.on('data', () => {});
function rpc(method, params, t = 600000) { return new Promise((res, rej) => { const n = ++id; const tm = setTimeout(() => { pending.delete(n); rej(new Error('timeout ' + method)); }, t); pending.set(n, (m) => { clearTimeout(tm); res(m); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); }); }
async function tool(name, args) { const r = await rpc('tools/call', { name, arguments: args }); if (r.error) return { status: 'rpc_error', message: JSON.stringify(r.error) }; try { return JSON.parse(r.result.content[0].text); } catch { return { status: 'bad', raw: r.result }; } }
const log = [];
async function step(label, name, args, okFn) {
  const r = await tool(name, args); const good = okFn ? okFn(r) : r.status === 'ok';
  log.push({ label, ok: good });
  process.stdout.write(`[${good ? 'PASS' : 'FAIL'}] ${label} (${name}) status=${r.status}${r.message ? ' msg=' + r.message : ''}\n`);
  if (!good) process.stdout.write(JSON.stringify(r).slice(0, 900) + '\n');
  return r;
}
await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'wf2', version: '1' } });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

const probe = await step('A 环境探测', 'tia_probe_environment', { version: VER }, (r) => r.status === 'ok');
process.stdout.write(`   ${JSON.stringify(probe).slice(0, 300)}\n`);
await step('B 实例列表', 'tia_list_instances', { version: VER }, (r) => r.status === 'ok' && Array.isArray(r.instances));
await step('C 项目列表', 'tia_list_projects', { folder: 'D:\\TIA_Test_Projects', version: VER, mode: MODE }, (r) => r.status === 'ok' && Array.isArray(r.projectsOnDisk));
const dt = await step('D 设备类型搜索', 'tia_list_device_types', { filter: 'CPU 1511', limit: 5, version: VER }, NO_CATALOG
  ? (r) => r.status === 'error' && /不提供 HardwareCatalog/.test(r.message || '')
  : (r) => r.status === 'ok' && Array.isArray(r.types) && r.types.length > 0);
process.stdout.write(`   ${NO_CATALOG ? 'expected unsupported: ' + dt.message : `count=${dt.types?.length} first=${JSON.stringify(dt.types?.[0])}`}\n`);
await step('E 设备列表', 'tia_list_devices', { projectPath: PROJ, version: VER, mode: MODE }, (r) => r.status === 'ok' && Array.isArray(r.devices) && r.devices.length > 0);
await step('F 关闭项目预览', 'tia_close_project', { projectPath: PROJ, version: VER, mode: MODE }, (r) => r.status === 'confirmation_required');
await step('G 关闭项目(确认)', 'tia_close_project', { projectPath: PROJ, version: VER, mode: MODE, confirm: true }, (r) => r.status === 'ok');
await step('H 删除块预览(高风险门)', 'tia_delete_block', { projectPath: PROJ, version: VER, mode: MODE, blockName: 'FB_Motor' }, (r) => r.status === 'confirmation_required');
await step('I 下载预览(高风险门)', 'tia_download', { projectPath: PROJ, version: VER, mode: MODE }, (r) => r.status === 'confirmation_required');

const pass = log.filter((l) => l.ok).length;
process.stdout.write(`\n==== SUPPLEMENTAL RESULT: ${pass}/${log.length} passed ====\n`);
child.stdin.end(); child.kill(); process.exit(pass === log.length ? 0 : 1);
