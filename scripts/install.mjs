// Writes the connector entry into WorkBuddy's MCP configuration.
// Portable: derives paths from this file, no machine-specific constants.
//
//   node scripts/install.mjs                       # dry run, local path mode
//   node scripts/install.mjs --write              # backup + persist
//   node scripts/install.mjs --mode npm --write     # npx -y tia-portal-openness-mcp@latest
//   node scripts/install.mjs --mode github --github OWNER/REPO --write
//   node scripts/install.mjs --remove --write      # remove our key only
//
// SAFETY: dry-run by default; backs up before writing; edits only our own key;
//         uses temp-file + rename; never touches other connectors.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'server', 'bin', 'entry.mjs');
const KEY = 'connector:tia-portal-openness';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => (has(f) ? argv[argv.indexOf(f) + 1] : undefined);
const WRITE = has('--write');
const REMOVE = has('--remove');
const MODE = val('--mode') || 'local';
const GITHUB_SPEC = val('--github') || (MODE.startsWith('github:') ? MODE : null);
const TARGET = val('--config') || path.join(os.homedir(), '.workbuddy', 'connectors', 'default', 'mcp.json');

if (!fs.existsSync(ENTRY)) {
  console.error(`ERROR: 未找到服务端入口 ${ENTRY}`);
  process.exit(2);
}
if (!['local', 'npm', 'github'].includes(MODE) && !MODE.startsWith('github:')) {
  console.error('ERROR: --mode 只能是 local / npm / github');
  process.exit(2);
}
if ((MODE === 'github' || MODE.startsWith('github:')) && !GITHUB_SPEC) {
  console.error('ERROR: github 模式需要 --github OWNER/REPO 或 --mode github:OWNER/REPO');
  process.exit(2);
}

const localEntry = {
  type: 'stdio',
  command: process.execPath,
  args: [ENTRY],
  timeout: 600000,
  disabled: false,
};
const npmEntry = {
  type: 'stdio',
  command: 'npx',
  args: ['-y', 'tia-portal-openness-mcp@latest'],
  timeout: 600000,
  disabled: false,
};
const githubEntry = {
  type: 'stdio',
  command: 'npx',
  args: ['-y', GITHUB_SPEC.startsWith('github:') ? GITHUB_SPEC : `github:${GITHUB_SPEC}#v1.2.0`],
  timeout: 600000,
  disabled: false,
};
const wanted = MODE === 'npm' ? npmEntry : (MODE === 'github' || MODE.startsWith('github:')) ? githubEntry : localEntry;

function ts() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function loadConfig() {
  if (!fs.existsSync(TARGET)) return { cfg: { mcpServers: {} }, existed: false };
  const raw = fs.readFileSync(TARGET, 'utf8');
  let cfg;
  try { cfg = JSON.parse(raw); }
  catch (e) {
    console.error(`ERROR: 无法解析 ${TARGET}: ${e.message}`);
    console.error('请先手动备份该文件，不要让它被空配置覆盖。');
    process.exit(2);
  }
  if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object') cfg.mcpServers = {};
  return { cfg, existed: true };
}

const { cfg, existed } = loadConfig();
const beforeKeys = Object.keys(cfg.mcpServers).sort();

if (REMOVE) delete cfg.mcpServers[KEY];
else cfg.mcpServers[KEY] = wanted;

const afterKeys = Object.keys(cfg.mcpServers).sort();
const added = afterKeys.filter((k) => !beforeKeys.includes(k));
const removed = beforeKeys.filter((k) => !afterKeys.includes(k));

console.log(`目标文件: ${TARGET} (${existed ? '存在' : '不存在，将新建'})`);
console.log(`模式: ${REMOVE ? '移除' : MODE}`);
console.log(`操作: ${REMOVE ? '删除' : '写入'} 键 "${KEY}"`);
console.log(`键变化 -> 新增: [${added.join(', ')}] 丢失: [${removed.join(', ')}]`);
if (!REMOVE) console.log(`将写入内容:\n${JSON.stringify(wanted, null, 2)}`);

if (!WRITE) {
  console.log('\nDRY RUN：未写入任何文件。确认无误后加 --write 落盘。');
  process.exit(0);
}

if (existed) {
  const bak = `${TARGET}.bak-${ts()}`;
  fs.copyFileSync(TARGET, bak);
  console.log(`已备份: ${bak}`);
}

fs.mkdirSync(path.dirname(TARGET), { recursive: true });
const tmp = `${TARGET}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
fs.renameSync(tmp, TARGET);
console.log(`已写入: ${TARGET}`);
console.log('请完全退出并重启 WorkBuddy 客户端，再到「连接器」页信任/启用。');
