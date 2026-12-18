import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { callBridge } from './bridge.mjs';
import { MOCK } from './mock.mjs';

const SERVER_VERSION = '1.2.0';

function log(msg) { process.stderr.write(`[tia-server] ${msg}\n`); }

// ---- shared zod shapes ---------------------------------------------------
const versionParam = z.string().optional().describe(
  '目标 Openness/Portal 版本，如 V16、V17、V20、V21（支持 V16–V21）。默认 auto 自动检测已安装的最高版本。');
const modeParam = z.enum(['attach', 'headless', 'visible']).optional().describe(
  '连接方式。attach=附着到已运行的 TIA Portal（默认，不关闭界面）；headless=Openness 启动无界面实例；visible=启动带界面实例。');
const projectPathParam = z.string().optional().describe('工程文件路径（.ap16/.ap17/...）。');
const plcNameParam = z.string().optional().describe('PLC 名称（PlcSoftware.Name）或设备名；省略时取工程中第一个 PLC。');
const confirmParam = z.boolean().optional().describe(
  '安全确认。所有会修改工程或下载到 PLC 的操作必须显式传 true 才会执行；默认 false 仅返回预览。');

// ---- result builders -----------------------------------------------------
function textResult(obj, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], isError };
}

function confirmPreview(action, summary, params) {
  return textResult({
    status: 'confirmation_required',
    action,
    summary,
    wouldCall: { action, params },
    message: '这是写操作。确认无误后，请用完全相同的参数并设 confirm=true 重新调用。',
    mock: MOCK,
  });
}

function errResult(e) {
  const kind = e.kind || 'runtime';
  const hints = [];
  if (/权限|SecurityException|Openness 组/i.test(e.message)) {
    hints.push('确认当前用户属于 Siemens TIA Openness 组（V17 及以上另需 Siemens TIA Engineer 组），且已注销重新登录；新版本还需管理员完整令牌。');
  }
  if (/没有运行中的 TIA Portal|未找到.*实例/i.test(e.message)) {
    hints.push('先手动打开 TIA Portal，或把 mode 设为 headless/visible。');
  }
  if (/程序集|Assembly|类型为找到|类型未找到/i.test(e.message)) {
    hints.push('确认以 64 位 PowerShell 5.1 运行，且 Version 与本机 Portal 版本一致。');
  }
  if (/transaction|ExclusiveAccess/i.test(e.message)) {
    hints.push('同一时刻只能有一个 ExclusiveAccess；确认没有其他 Openness 客户端占用。');
  }
  return textResult({
    status: 'error',
    kind,
    message: e.message,
    hints,
    mock: MOCK,
  }, true);
}

// ---- registration helper -------------------------------------------------
const server = new McpServer({
  name: 'tia-portal-openness',
  version: SERVER_VERSION,
});

function readTool(name, meta, schema, action, mapParams = (a) => a) {
  server.registerTool(name, {
    title: meta.title,
    description: meta.description,
    inputSchema: schema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try {
      const params = mapParams(args);
      const r = await callBridge(action, params, { version: args.version, mode: args.mode });
      return textResult({ status: 'ok', ...r.data, mock: MOCK });
    } catch (e) {
      log(`tool ${name} failed: ${e.message}`);
      return errResult(e);
    }
  });
}

function writeTool(name, meta, schema, action, summaryFn, mapParams = (a) => a) {
  server.registerTool(name, {
    title: meta.title,
    description: meta.description,
    inputSchema: schema,
    annotations: { readOnlyHint: false, destructiveHint: meta.destructive === true, idempotentHint: false, openWorldHint: false },
  }, async (args) => {
    if (args.confirm !== true) {
      return confirmPreview(action, summaryFn(args), { ...args, confirm: true });
    }
    try {
      const params = mapParams(args);
      const r = await callBridge(action, params, { version: args.version, mode: args.mode });
      return textResult({ status: 'ok', ...r.data, mock: MOCK });
    } catch (e) {
      log(`tool ${name} failed: ${e.message}`);
      return errResult(e);
    }
  });
}

// ---- READ TOOLS ----------------------------------------------------------
readTool('tia_probe_environment', {
  title: '探测 TIA Portal 环境',
  description: '检测本机安装的 TIA Portal 版本、PublicAPI 程序集目录、运行中的 TIA 进程、Openness 用户组与令牌状态。任何连接类工具之前先调它做前置检查。不需要连接工程，只读、无副作用。',
}, { version: versionParam }, 'probe_environment');

readTool('tia_list_instances', {
  title: '列出可附着的 TIA 实例',
  description: '列出当前运行、可被 Openness 附着的 TIA Portal 实例及其 PID 与已打开工程。用于决定 attach 目标。需要加载程序集，只读。',
}, { version: versionParam }, 'list_instances');

readTool('tia_list_projects', {
  title: '列出工程',
  description: '列出磁盘目录中的 TIA 工程文件（.ap16/.ap17/...）以及当前 TIA 实例中已打开的工程。只读。',
}, {
  folder: z.string().optional().describe('要扫描的磁盘目录；不传则只列已打开工程。'),
  recursive: z.boolean().optional().describe('是否递归扫描子目录，默认 false。'),
  version: versionParam, mode: modeParam,
}, 'list_projects');

readTool('tia_get_project_info', {
  title: '查看工程信息',
  description: '返回当前工程的名称、路径、设备列表与其中的 PLC 名称。用于确认操作目标。只读。',
}, { projectPath: projectPathParam, version: versionParam, mode: modeParam }, 'get_project_info');

readTool('tia_list_devices', {
  title: '列出设备与模块',
  description: '列出工程中的设备树：设备、设备项/模块及其类型标识。只读。',
}, { projectPath: projectPathParam, version: versionParam, mode: modeParam }, 'list_devices');

readTool('tia_list_device_types', {
  title: '搜索硬件目录中的设备类型',
  description: '在本机 TIA 硬件目录中按关键词搜索设备/CPU 的类型标识（typeIdentifier），用于 add_device。例如 filter="CPU 1511" 或 "S7-1500"。只读，不需要打开工程。',
}, {
  filter: z.string().optional().describe('搜索关键词，如 "CPU 1511"、"S7-1200"、"S7-1500"。默认 S7-1500。'),
  limit: z.number().int().optional().describe('返回条数上限，默认 40。'),
  version: versionParam,
}, 'list_device_types');

readTool('tia_list_blocks', {
  title: '列出 PLC 程序块',
  description: '列出指定 PLC 中全部程序块（OB/FB/FC/DB 等）的名称、类型与块号。只读。',
}, { projectPath: projectPathParam, plcName: plcNameParam, version: versionParam, mode: modeParam }, 'list_blocks');

readTool('tia_read_block_source', {
  title: '读取块源码/导出内容',
  description: '将指定程序块导出为 TIA XML（SimaticML）并返回文本内容，用于阅读或分析 PLC 代码。导出到临时目录并自动清理，不修改工程。只读。',
}, {
  projectPath: projectPathParam, plcName: plcNameParam,
  blockName: z.string().describe('要导出的块名，如 Main、FB_Motor。'),
  version: versionParam, mode: modeParam,
}, 'read_block_source');

// ---- WRITE TOOLS (confirmation gated) -----------------------------------
writeTool('tia_create_project', {
  title: '新建 TIA 工程',
  destructive: false,
  description: '在指定目录新建一个 TIA 工程。写操作，必须 confirm=true 才执行；先预览再确认。',
}, {
  projectPath: z.string().describe('新工程的存放目录（绝对路径）。'),
  projectName: z.string().describe('新工程名称。'),
  save: z.boolean().optional().describe('创建后立即保存，默认 false。'),
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'create_project',
  (a) => `新建工程 "${a.projectName}" 于 ${a.projectPath}`);

writeTool('tia_open_project', {
  title: '打开 TIA 工程',
  destructive: false,
  description: '在已附着/新启动的 TIA 实例中打开指定工程，便于后续操作。写操作（改变会话状态），必须 confirm=true。',
}, {
  projectPath: z.string().describe('要打开的工程文件绝对路径。'),
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'open_project',
  (a) => `打开工程 ${a.projectPath}`);

writeTool('tia_add_device', {
  title: '在工程中新建设备/PLC',
  destructive: false,
  description: '向工程添加一个硬件设备（通常是 CPU），从而创建 PlcSoftware 容器，之后才能导入 SCL/建块/编译。typeIdentifier 可用 tia_list_device_types 查询；省略时用常见的 S7-1500 CPU 1511-1 PN。写操作，必须 confirm=true。',
}, {
  projectPath: projectPathParam,
  typeIdentifier: z.string().optional().describe('硬件类型标识，如 OrderNumber:6ES7 511-1AK02-0AB0/V2.8。省略时用默认 S7-1500 CPU。'),
  name: z.string().optional().describe('新设备名称，默认 PLC_1。'),
  save: z.boolean().optional().describe('创建后立即保存工程，默认 false。'),
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'add_device',
  (a) => `在工程中添加设备 "${a.name || 'PLC_1'}"（${a.typeIdentifier || '默认 S7-1500 CPU'}）`);

writeTool('tia_import_scl', {
  title: '导入 SCL 源文件并生成块',
  destructive: false,
  description: '把磁盘上的 .scl 源文件创建为 TIA 外部源，再执行“从源生成块”。这是 Openness 编程写 PLC 代码的标准路径（V17+ 用 CreateFromFile）。写操作，必须 confirm=true。',
}, {
  projectPath: projectPathParam, plcName: plcNameParam,
  sourceFiles: z.array(z.string()).describe('要导入的 .scl 源文件绝对路径数组。'),
  save: z.boolean().optional().describe('生成块后立即在同一会话保存工程。每个工具调用是独立进程，不保存则改动在进程退出后丢失。默认 false。'),
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'import_scl',
  (a) => `向 PLC "${a.plcName || '(默认)'}" 导入 ${(a.sourceFiles || []).length} 个 SCL 源文件并生成块`);

writeTool('tia_create_block', {
  title: '从 XML 模板创建程序块',
  destructive: false,
  description: '用 TIA 导出的 SimaticML XML 模板在 PLC 中创建一个新块，并指定块名。适合批量复制标准 FB/FC/DB。写操作，必须 confirm=true。',
}, {
  projectPath: projectPathParam, plcName: plcNameParam,
  templateFile: z.string().describe('块模板 XML 文件绝对路径（由 TIA 导出）。'),
  blockName: z.string().describe('新块名称。'),
  save: z.boolean().optional().describe('创建后立即在同一会话保存工程。每个工具调用是独立进程，不保存则改动在进程退出后丢失。默认 false。'),
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'create_block',
  (a) => `在 PLC "${a.plcName || '(默认)'}" 中用模板 ${a.templateFile} 创建块 "${a.blockName}"`);

writeTool('tia_delete_block', {
  title: '删除程序块',
  destructive: true,
  description: '从 PLC 中删除指定程序块（在 ExclusiveAccess 保护下执行）。不可逆，极其谨慎；必须 confirm=true。',
}, {
  projectPath: projectPathParam, plcName: plcNameParam,
  blockName: z.string().describe('要删除的块名。'),
  save: z.boolean().optional().describe('删除后立即在同一会话保存工程。默认 false。'),
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'delete_block',
  (a) => `⚠ 从 PLC "${a.plcName || '(默认)'}" 删除块 "${a.blockName}"（不可逆）`);

writeTool('tia_export_block', {
  title: '导出程序块到目录',
  destructive: false,
  description: '把指定块导出为 SimaticML XML 到磁盘目录。会在磁盘写文件，必须 confirm=true。',
}, {
  projectPath: projectPathParam, plcName: plcNameParam,
  blockName: z.string().describe('要导出的块名。'),
  outputDir: z.string().describe('导出目标目录（绝对路径）。'),
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'export_block',
  (a) => `导出块 "${a.blockName}" 到 ${a.outputDir}`);

writeTool('tia_compile', {
  title: '编译 PLC 软件',
  destructive: false,
  description: '通过 ICompilable 服务编译 PLC 软件，返回错误与警告数量及明细。会改变编译状态，必须 confirm=true。',
}, {
  projectPath: projectPathParam, plcName: plcNameParam,
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'compile',
  (a) => `编译 PLC "${a.plcName || '(默认)'}" 的软件`);

writeTool('tia_save_project', {
  title: '保存 TIA 工程',
  destructive: false,
  description: '保存当前工程，把内存中的修改写入磁盘。写操作，必须 confirm=true。',
}, {
  projectPath: projectPathParam,
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'save_project',
  (a) => `保存工程 ${a.projectPath || '(当前打开的工程)'}`);

writeTool('tia_close_project', {
  title: '关闭 TIA 工程',
  destructive: false,
  description: '关闭当前工程（本工具不自动保存，请先调用 tia_save_project）。写操作，必须 confirm=true。',
}, {
  projectPath: projectPathParam,
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'close_project',
  (a) => `关闭工程 ${a.projectPath || '(当前打开的工程)'}`);

writeTool('tia_download', {
  title: '下载到 PLC（高风险）',
  destructive: true,
  description: '通过 DownloadProvider 把配置下载到真实 PLC，会改变现场设备运行状态，风险极高。执行前务必确认已编译无误、目标设备正确、现场安全。必须 confirm=true。',
}, {
  projectPath: projectPathParam, plcName: plcNameParam,
  version: versionParam, mode: modeParam, confirm: confirmParam,
}, 'download',
  (a) => `⚠⚠ 将工程下载到真实 PLC "${a.plcName || '(默认)'}"（会改变现场设备，极高风险）`);

// ---- start ---------------------------------------------------------------
const transport = new StdioServerTransport();
await server.connect(transport);
log(`tia-portal-openness v${SERVER_VERSION} ready (mock=${MOCK}, tools=19)`);
