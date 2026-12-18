#!/usr/bin/env node
// 真实验证 create_block（从 XML 模板建块）与 delete_block，含 save 持久化
import { spawn } from 'node:child_process';
import path from 'node:path';
const NODE = process.execPath, ENTRY = path.resolve('server/bin/entry.mjs');
const VER = process.env.TIA_VER || 'V21', MODE = process.env.TIA_MODE || 'headless';
const PROJ = process.env.TIA_PROJ || 'D:\\TIA_Test_Projects\\WorkBuddyDemo\\WorkBuddyDemo.ap21';
const TPL = process.env.TIA_TPL || 'D:\\TIA_Test_Projects\\exports\\FB_Motor.xml';
const NEWBLK = process.env.TIA_NEWBLK || 'FB_Copy';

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
await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'wf3', version: '1' } });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
const base = { projectPath: PROJ, version: VER, mode: MODE };

await step('1 create_block 预览', 'tia_create_block', { ...base, templateFile: TPL, blockName: NEWBLK }, (r) => r.status === 'confirmation_required');
const cb = await step('2 create_block(确认,save)', 'tia_create_block', { ...base, templateFile: TPL, blockName: NEWBLK, save: true, confirm: true }, (r) => r.status === 'ok');
process.stdout.write(`   block=${cb.block} saved=${cb.saved}\n`);
const blks = await step('3 列块(验证持久化)', 'tia_list_blocks', { ...base }, (r) => r.status === 'ok' && r.blocks?.some((b) => b.name === NEWBLK));
process.stdout.write(`   blocks=${JSON.stringify(blks.blocks)}\n`);
await step('4 delete_block 预览', 'tia_delete_block', { ...base, blockName: NEWBLK }, (r) => r.status === 'confirmation_required');
const db = await step('5 delete_block(确认,save)', 'tia_delete_block', { ...base, blockName: NEWBLK, save: true, confirm: true }, (r) => r.status === 'ok');
process.stdout.write(`   deleted=${db.deleted} saved=${db.saved}\n`);
const blks2 = await step('6 列块(验证删除)', 'tia_list_blocks', { ...base }, (r) => r.status === 'ok' && !r.blocks?.some((b) => b.name === NEWBLK));
process.stdout.write(`   blocks=${JSON.stringify(blks2.blocks)}\n`);

const pass = log.filter((l) => l.ok).length;
process.stdout.write(`\n==== BLOCKOPS RESULT: ${pass}/${log.length} passed ====\n`);
child.stdin.end(); child.kill(); process.exit(pass === log.length ? 0 : 1);
