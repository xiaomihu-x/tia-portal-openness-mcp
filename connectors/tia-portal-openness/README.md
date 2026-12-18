# TIA Portal Openness 连接器（WorkBuddy）

用自然语言驱动**本机**西门子 TIA Portal 完成 PLC 工程与程序自动化。基于 TIA Portal Openness .NET API，通过本地 stdio MCP 服务 + PowerShell 桥接脚本实现。

## 能力

- 兼容 **TIA Portal V16 / V17 / V20 / V21**（V16/V17 单体程序集、V21 模块化程序集分别处理；自动探测已装版本并可选 `version` 指定）
- 探测本机 TIA Portal 安装、PublicAPI、运行实例、Openness 权限状态
- 列出/打开/**新建**工程，查看设备树与程序块
- 搜索硬件目录并**向工程添加 CPU/设备**（打通「空工程→可编程」链路）
- 读取任意块的 XML 源码，或导出到磁盘（导出前自动编译）
- **导入 `.scl` 源文件并从源生成块**（Openness 官方唯一可编程写代码路径）
- 用 XML 模板创建块、删除块
- 编译（返回错误/警告明细）、保存、关闭工程；写操作可选 `save:true` 立即落盘
- 下载到真实 PLC（高风险，双重确认）
- 所有写操作强制两段式确认；`tia_download` / `tia_delete_block` 需额外复述风险

## 边界

- 仅 Windows，仅操作本机已安装的 TIA Portal
- Openness 是工程自动化 API，**不能读写 PLC 实时变量**（那用 OPC UA / S7 协议）
- 不支持逐行编辑 LAD/FBD/STL；代码生成走 SCL 外部源工作流
- 不支持切换 CPU RUN/STOP（Openness 无独立 API）

## 前置条件

1. 安装 TIA Portal 时勾选 **TIA Portal Openness** 选件（免费，无需单独许可证）。
2. 把当前 Windows 用户加入本地组 **`Siemens TIA Openness`**；V17 及以上还需加入 **`Siemens TIA Engineer`**（旧文档简称 `TIA Engineer`）。V20/V21 等新版本启动 Portal 实例时还可能需要管理员完整令牌（以管理员身份运行客户端）。
3. **注销并重新登录**（关键！Windows 令牌在登录时生成，加组后不重登则权限不生效）。
4. 64 位 Windows PowerShell 5.1（系统自带 `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`）。
5. Node.js >= 18（用于运行 MCP 服务）。
6. 首次连接时，在 TIA Portal 弹出的 Openness 防火墙提示中选择「允许」。

用 `tia_probe_environment` 工具可一次性核对以上环境（重点看 `tokenHasOpennessGroup`）。

## 工具清单（19 个）

只读：`tia_probe_environment`、`tia_list_instances`、`tia_list_projects`、`tia_get_project_info`、`tia_list_devices`、`tia_list_device_types`、`tia_list_blocks`、`tia_read_block_source`

写操作（需 `confirm=true`）：`tia_create_project`、`tia_open_project`、`tia_add_device`、`tia_import_scl`、`tia_create_block`、`tia_delete_block`、`tia_export_block`、`tia_compile`、`tia_save_project`、`tia_close_project`、`tia_download`

详细用法与路由见 `skills/tia-portal-openness/SKILL.md`。

## 本地安装（今天就能用）

连接器包本身是「上架形态」：`mcp.json` 用 `npx -y tia-portal-openness-mcp@latest` 获取服务端。本地自用可改为直接指向本机服务端目录，免去发布 npm 包：

编辑 `~/.workbuddy/connectors/default/mcp.json`，在 `mcpServers` 中加入（路径按实际调整）：

```json
{
  "mcpServers": {
    "connector:tia-portal-openness": {
      "type": "stdio",
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["D:\\path\\to\\REPO\\server\\bin\\entry.mjs"],
      "timeout": 600000,
      "disabled": false
    }
  }
}
```

然后**完全退出并重启 WorkBuddy 客户端**，到「连接器」页信任/启用它。列表里没有就用右上角「自定义连接器」入口把该条目粘进去。

## 项目结构说明

仓库根目录：

- `server/`：MCP 服务端源码（Node.js + `bin/entry.mjs` 入口 + `bridge/OpennessBridge.ps1` 桥接脚本）
- `connectors/tia-portal-openness/`：连接器上架形态包（本目录）
- `tests/smoke.mjs`：协议级冒烟测试（含负例）
- `scripts/`：安装脚本、兼容性体检与多版本验证脚本
- `docs/VALIDATION.md`：四版本验证结论

## 安全说明

所有会修改工程或下载到 PLC 的工具默认只返回预览，`confirm=true` 才执行。`tia_delete_block`（不可逆）与 `tia_download`（影响现场设备）在执行前务必人工复核目标。

## 版本兼容矩阵

| | V16 | V17 | V20 | V21 |
|---|---|---|---|---|
| 程序集布局 | 单体 | 单体 | 单体 | 模块化（`net48`） |
| `tia_list_device_types`（硬件目录） | 不支持 | 不支持 | 支持 | 支持 |
| `tia_add_device` 默认 CPU | 支持 | 支持 | 支持 | 支持 |
| 其余 17 个工具（端到端真实调用） | 全通过 | 全通过 | 全通过 | 全通过 |

`tia_download` 因无真实 PLC 硬件，4 个版本均只验证高风险确认门，未实际下载。

V16/V17 请用 `typeIdentifier`（如 `OrderNumber:6ES7 511-1AK02-0AB0/V2.8`）直接添加 CPU；V20/V21 可先用 `tia_list_device_types` 搜索。多版本共存时务必在每次调用显式传 `version`。V20/V21 启动 Portal 实例可能需要管理员完整令牌（以管理员身份运行 WorkBuddy）。

## 版本

1.2.0 — 见 `CHANGELOG.md`。
