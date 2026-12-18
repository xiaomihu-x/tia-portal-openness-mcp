#!/usr/bin/env node
// 真实 V21 端到端：新建工程 -> 添加 CPU -> 导入 SCL 生成块 -> 编译 -> 列块
// -> 读块源码 -> 导出块 -> 保存。全部走 MCP 协议 + confirm 门。
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

const NODE = process.execPath;
const ENTRY = path.resolve('server/bin/entry.mjs');
// Defaults reproduce the V21 run; override via env for other Portal versions,
// e.g. TIA_VER=V16 TIA_EXT=ap16 TIA_NAME=WorkBuddyDemoV16 TIA_CPU_TID=OrderNumber:...
const DIR = process.env.TIA_DIR || 'D:\\TIA_Test_Projects';
const VER = process.env.TIA_VER || 'V21';
const NAME = process.env.TIA_NAME || 'WorkBuddyDemo';
const EXT = process.env.TIA_EXT || (VER === 'V16' ? 'ap16' : 'ap21');
const PROJ = process.env.TIA_PROJ || `${DIR}\\${NAME}\\${NAME}.${EXT}`;
const MODE = process.env.TIA_MODE || 'headless';
const CPU_TID = process.env.TIA_CPU_TID || 'OrderNumber:6ES7 511-1AK02-0AB0/V2.8'; // CPU 1511-1 PN（V21 实测可导入 SCL）
const SCL = process.env.TIA_SCL || `${DIR}\\FB_Motor.scl`;
const OUTDIR = process.env.TIA_OUTDIR || `${DIR}\\exports`;

// Do NOT pre-create ${DIR}\${NAME}: TIA Projects.Create fails if the target
// subfolder already exists. The SCL source lives beside it in DIR instead.
fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(SCL, [
  'FUNCTION_BLOCK "FB_Motor"',
  '{ S7_Optimized_Access := \'TRUE\' }',
  'VERSION : 0.1',
  'VAR_INPUT',
  '    start : Bool;',
  '    speed : Int;',
  'END_VAR',
  'VAR_OUTPUT',
  '    running : Bool;',
  'END_VAR',
  'BEGIN',
  '    running := start AND (speed > 0);',
  'END_FUNCTION_BLOCK',
  '',
].join('\n'), { encoding: 'utf8' });

const child = spawn(NODE, [ENTRY], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TIA_MOCK: '' } });
let id = 0, buf = '';
const pending = new Map();
child.stdout.on('data', (b) => { buf += b.toString('utf8'); let nl; while ((nl = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (!line) continue; let m; try { m = JSON.parse(line); } catch { continue; } if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } });
child.stderr.on('data', () => {});
function rpc(method, params, t = 600000) { return new Promise((res, rej) => { const n = ++id; const tm = setTimeout(() => { pending.delete(n); rej(new Error('timeout ' + method)); }, t); pending.set(n, (m) => { clearTimeout(tm); res(m); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); }); }
async function tool(name, args) { const r = await rpc('tools/call', { name, arguments: args }); if (r.error) return { status: 'rpc_error', message: JSON.stringify(r.error) }; try { return JSON.parse(r.result.content[0].text); } catch { return { status: 'bad', raw: r.result }; } }

const log = [];
async function step(label, name, args, okFn) {
  const t0 = Date.now();
  const r = await tool(name, args);
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  const good = okFn ? okFn(r) : r.status === 'ok';
  log.push({ label, tool: name, sec, status: r.status, ok: good, error: r.message });
  process.stdout.write(`[${good ? 'PASS' : 'FAIL'}] ${label} (${name}, ${sec}s) status=${r.status}${r.message ? ' msg=' + r.message : ''}\n`);
  if (!good) process.stdout.write(JSON.stringify(r, null, 2).slice(0, 1200) + '\n');
  return r;
}

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'wf', version: '1' } });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
const base = { projectPath: PROJ, version: VER, mode: MODE };

await step('1 新建工程(确认)', 'tia_create_project', { projectPath: DIR, projectName: NAME, version: VER, mode: MODE, confirm: true }, (r) => r.status === 'ok');
await step('2 添加CPU预览', 'tia_add_device', { ...base }, (r) => r.status === 'confirmation_required');
await step('3 添加CPU(确认)', 'tia_add_device', { ...base, typeIdentifier: CPU_TID, name: 'PLC_1', save: true, confirm: true }, (r) => r.status === 'ok' && r.plcs?.includes('PLC_1'));
await step('4 导入SCL预览', 'tia_import_scl', { ...base, sourceFiles: [SCL] }, (r) => r.status === 'confirmation_required');
const imp = await step('5 导入SCL生成块(确认)', 'tia_import_scl', { ...base, sourceFiles: [SCL], save: true, confirm: true }, (r) => r.status === 'ok' && r.saved === true);
process.stdout.write(`   generatedCount=${imp.generatedCount} saved=${imp.saved}\n`);
const comp = await step('6 编译(确认)', 'tia_compile', { ...base, confirm: true }, (r) => r.status === 'ok');
process.stdout.write(`   compile state=${comp.state} errors=${comp.errorCount} warnings=${comp.warningCount}\n`);
// import_scl 已在生成块后 save=true 落盘；后续只读/导出工具可见新块
const blks = await step('7 列出程序块', 'tia_list_blocks', { ...base }, (r) => r.status === 'ok' && r.blocks?.some((b) => b.name === 'FB_Motor'));
process.stdout.write(`   blocks=${JSON.stringify(blks.blocks)}\n`);
const src = await step('8 读取块源码', 'tia_read_block_source', { ...base, blockName: 'FB_Motor' }, (r) => r.status === 'ok' && typeof r.content === 'string' && r.content.includes('FB_Motor'));
process.stdout.write(`   contentLength=${src.contentLength} format=${src.format}\n`);
const exp = await step('9 导出块(确认)', 'tia_export_block', { ...base, blockName: 'FB_Motor', outputDir: OUTDIR, confirm: true }, (r) => r.status === 'ok' && r.files?.length > 0);
process.stdout.write(`   files=${JSON.stringify(exp.files)}\n`);
await step('10 保存工程(确认)', 'tia_save_project', { ...base, confirm: true }, (r) => r.status === 'ok');

const pass = log.filter((l) => l.ok).length;
process.stdout.write(`\n==== WORKFLOW RESULT: ${pass}/${log.length} passed ====\n`);
child.stdin.end(); child.kill();
process.exit(pass === log.length ? 0 : 1);
