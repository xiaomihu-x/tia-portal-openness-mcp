#!/usr/bin/env node
// 逐项验证 Openness MCP 接口：通过真实 MCP stdio 协议驱动服务端，
// 打开刚创建的 V21 工程，依次调用每个工具并打印结构化结果。
// 用法：node scripts/verify-interfaces.mjs [projectPath]
import { spawn } from 'node:child_process';
import path from 'node:path';

const NODE = process.execPath;
const ENTRY = path.resolve('server/bin/entry.mjs');
const PROJ = process.env.TIA_PROJ || process.argv[2] || 'D:\\TIA_Test_Projects\\WorkBuddyDemo\\WorkBuddyDemo.ap21';
const VER = process.env.TIA_VER || 'V21';
const MODE = process.env.TIA_MODE || 'headless';
const FOLDER = process.env.TIA_FOLDER || 'D:\\TIA_Test_Projects';

const child = spawn(NODE, [ENTRY], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, TIA_MOCK: '' },
});
let id = 0, buf = '';
const pending = new Map();
child.stdout.on('data', (b) => {
  buf += b.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
child.stderr.on('data', (b) => {
  const s = b.toString('utf8');
  if (process.env.TIA_VERBOSE) process.stderr.write(s);
});
function rpc(method, params, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => { pending.delete(n); reject(new Error('rpc timeout ' + method)); }, timeoutMs);
    pending.set(n, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
}
async function tool(name, args) {
  const r = await rpc('tools/call', { name, arguments: args });
  if (r.error) return { status: 'rpc_error', message: JSON.stringify(r.error) };
  try { return JSON.parse(r.result.content[0].text); }
  catch { return { status: 'bad_result', raw: r.result?.content?.[0]?.text }; }
}

const results = [];
async function step(label, name, args, expect) {
  process.stdout.write(`\n>>> ${label}: ${name}\n`);
  const t0 = Date.now();
  const r = await tool(name, args);
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  const want = expect || (name.match(/^tia_(probe|list|get|read)/) ? 'ok' : 'confirmation_required');
  const ok = r.status === want;
  const brief = { step: label, tool: name, sec, status: r.status, want, ok, mock: r.mock };
  if (r.status === 'error') brief.error = r.message;
  if (r.status === 'confirmation_required') brief.confirm = true;
  results.push(brief);
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label} expect=${want} got=${r.status} (${sec}s)\n`);
  // 精简打印关键字段
  const show = { ...r };
  if (typeof show.content === 'string' && show.content.length > 600) show.content = show.content.slice(0, 600) + '…';
  if (Array.isArray(show.blocks)) show.blocks = show.blocks.slice(0, 8);
  if (Array.isArray(show.devices)) show.devices = show.devices.slice(0, 4);
  if (Array.isArray(show.content)) show.content = '[array]';
  process.stdout.write(JSON.stringify(show, null, 2).slice(0, 2200) + '\n');
  return r;
}

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-interfaces', version: '1' } });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

process.stdout.write(`目标工程: ${PROJ}\n版本: ${VER}  模式: ${MODE}\n`);

// 0) 环境自检
await step('0-环境', 'tia_probe_environment', {});

// 1) 打开刚创建的项目（写操作，确认门）
const preview = await step('1a-打开预览', 'tia_open_project', { projectPath: PROJ, version: VER, mode: MODE });
if (preview.status === 'confirmation_required') {
  await step('1b-打开确认', 'tia_open_project', { projectPath: PROJ, version: VER, mode: MODE, confirm: true }, 'ok');
}

// 2) 只读接口逐项
await step('2-工程信息', 'tia_get_project_info', { projectPath: PROJ, version: VER, mode: MODE });
await step('3-设备列表', 'tia_list_devices', { projectPath: PROJ, version: VER, mode: MODE });
await step('4-列出磁盘工程', 'tia_list_projects', { folder: FOLDER, version: VER, mode: MODE });
await step('5-块列表', 'tia_list_blocks', { projectPath: PROJ, version: VER, mode: MODE }, 'ok');

// 3) 写接口确认门预览（不实际执行）
await step('6-保存预览', 'tia_save_project', { projectPath: PROJ, version: VER, mode: MODE });
await step('7-关闭预览', 'tia_close_project', { projectPath: PROJ, version: VER, mode: MODE });
await step('8-编译预览', 'tia_compile', { projectPath: PROJ, version: VER, mode: MODE });
await step('9-下载预览(高风险)', 'tia_download', { projectPath: PROJ, version: VER, mode: MODE });

const pass = results.filter((r) => r.ok).length;
process.stdout.write('\n\n==== 汇总 ====\n');
process.stdout.write(JSON.stringify(results, null, 2) + '\n');
process.stdout.write(`\n==== INTERFACES RESULT: ${pass}/${results.length} passed ====\n`);

child.stdin.end(); child.kill();
process.exit(pass === results.length ? 0 : 1);
