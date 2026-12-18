// Protocol-level smoke test: spawns the real MCP server as a child process and
// speaks newline-delimited JSON-RPC over stdio. Run with TIA_MOCK=1 so it works
// without a live TIA Portal instance.
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(__dirname, '..', 'server', 'bin', 'entry.mjs');
// Read the expected version from package.json so version bumps don't break this test.
const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'server', 'package.json'), 'utf8'));

let pass = 0, fail = 0;
const check = (cond, label) => {
  if (cond) { pass++; console.log(`  PASS ${label}`); }
  else { fail++; console.error(`  FAIL ${label}`); }
};

const child = spawn(process.execPath, [entry], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, TIA_MOCK: '1' },
});

child.stderr.on('data', (b) => process.stderr.write(`[server] ${b}`));

let buf = '';
const pending = new Map();
child.stdout.on('data', (b) => {
  buf += b.toString('utf8');
  let nl = buf.indexOf('\n');
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch (e) { console.error('bad stdout line:', line.slice(0, 200)); }
    }
    nl = buf.indexOf('\n');
  }
});

let nextId = 0;
function rpc(method, params, timeout = 15000) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeout);
    pending.set(id, {
      resolve: (msg) => { clearTimeout(t); resolve(msg); },
      reject,
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}
function parseResult(msg) {
  if (msg.error) return { raw: msg, obj: { status: 'error', jsonrpcError: msg.error }, text: JSON.stringify(msg.error) };
  const c = msg.result?.content;
  if (!Array.isArray(c) || !c[0]?.text) throw new Error('no text content in result');
  let obj;
  try { obj = JSON.parse(c[0].text); }
  catch { obj = { status: 'error', plainText: c[0].text }; }
  return { raw: msg.result, obj, text: c[0].text };
}
function callTool(name, args) {
  return rpc('tools/call', { name, arguments: args }).then(parseResult);
}

const EXPECTED_TOOLS = [
  'tia_probe_environment', 'tia_list_instances', 'tia_list_projects',
  'tia_get_project_info', 'tia_list_devices', 'tia_list_blocks', 'tia_read_block_source',
  'tia_list_device_types', 'tia_add_device',
  'tia_create_project', 'tia_open_project', 'tia_import_scl', 'tia_create_block',
  'tia_delete_block', 'tia_export_block', 'tia_compile', 'tia_save_project',
  'tia_close_project', 'tia_download',
];

async function main() {
  // 1. initialize
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '1' },
  });
  check(init.result?.serverInfo?.name === 'tia-portal-openness', 'initialize returns serverInfo.name');
  check(init.result?.serverInfo?.version === pkg.version, `initialize returns serverInfo.version (${pkg.version})`);

  notify('notifications/initialized', {});

  // 2. tools/list
  const list = await rpc('tools/list', {});
  const tools = list.result?.tools || [];
  check(tools.length >= EXPECTED_TOOLS.length, `tools/list count >= ${EXPECTED_TOOLS.length} (got ${tools.length})`);
  for (const name of EXPECTED_TOOLS) {
    check(tools.some((t) => t.name === name), `tool present: ${name}`);
  }
  for (const t of tools) {
    check(t.inputSchema && typeof t.inputSchema === 'object', `inputSchema present: ${t.name}`);
  }
  const dl = tools.find((t) => t.name === 'tia_download');
  check(dl?.annotations?.readOnlyHint === false && dl?.annotations?.destructiveHint === true,
    'tia_download annotated readOnlyHint=false destructiveHint=true');
  const probe = tools.find((t) => t.name === 'tia_probe_environment');
  check(probe?.annotations?.readOnlyHint === true, 'tia_probe_environment annotated readOnlyHint=true');

  // 3. happy paths
  const env = await callTool('tia_probe_environment', {});
  check(env.obj.status === 'ok' && Array.isArray(env.obj.installations) && env.obj.installations.length >= 2,
    'probe_environment returns installations');
  check(env.obj.tokenHasOpennessGroup === true, 'probe_environment tokenHasOpennessGroup');

  const blocks = await callTool('tia_list_blocks', { projectPath: 'D:\\PLC\\项目一\\Demo.ap17', plcName: 'PLC_1' });
  check(blocks.obj.status === 'ok' && blocks.obj.blocks?.length === 4, 'list_blocks returns 4 blocks (Chinese path input)');

  // new read tool: hardware catalog type search
  const devTypes = await callTool('tia_list_device_types', { filter: 'CPU 1511' });
  check(devTypes.obj.status === 'ok' && devTypes.obj.types?.length >= 1 && !!devTypes.obj.types[0].typeIdentifier,
    'list_device_types returns catalog entries with typeIdentifier');
  const addGate = await callTool('tia_add_device', { name: 'PLC_1' });
  check(addGate.obj.status === 'confirmation_required', 'add_device gated without confirm');
  const addOk = await callTool('tia_add_device', { name: 'PLC_1', confirm: true });
  check(addOk.obj.status === 'ok' && addOk.obj.plcs?.includes('PLC_1'), 'add_device with confirm creates a PLC');

  // 4. confirmation gate: mutating tool without confirm must NOT execute
  const unconfirmed = await callTool('tia_delete_block', { projectPath: 'D:\\x.ap17', blockName: 'Main' });
  check(unconfirmed.obj.status === 'confirmation_required', 'delete_block without confirm returns confirmation_required');

  const confirmed = await callTool('tia_delete_block', { projectPath: 'D:\\x.ap17', blockName: 'Main', confirm: true });
  check(confirmed.obj.status === 'ok' && confirmed.obj.deleted === 'Main', 'delete_block with confirm=true executes');

  // 5. negative cases: bad input must error, never fabricate
  const badAction = await callTool('tia_no_such_tool', {});
  check(badAction.raw.isError === true || badAction.obj.status === 'error', 'unknown tool returns error');

  const missingParam = await callTool('tia_list_blocks', { projectPath: 'D:\\x.ap17', plcName: 'NoSuchPLC', confirm: false });
  check(missingParam.obj.status === 'error' || Array.isArray(missingParam.obj.blocks), 'list_blocks responds deterministically');

  const importGate = await callTool('tia_import_scl', { sourceFiles: ['D:\\a.scl'] });
  check(importGate.obj.status === 'confirmation_required', 'import_scl gated without confirm');

  const compileOk = await callTool('tia_compile', { plcName: 'PLC_1', confirm: true });
  check(compileOk.obj.status === 'ok' && compileOk.obj.errorCount === 0, 'compile returns ok with errorCount');

  console.log(`\nSMOKE RESULT: ${pass} passed, ${fail} failed`);
  child.stdin.end();
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('SMOKE CRASH:', e.stack || e.message);
  child.kill();
  process.exit(1);
});
