# tia-portal-openness-mcp

用自然语言驱动**本机**西门子 TIA Portal 完成 PLC 工程与程序自动化的 MCP 连接器，最初为 WorkBuddy 制作，也可用于任何支持 stdio MCP 的客户端。

基于 TIA Portal Openness .NET API：Node.js 侧的 stdio MCP 服务 + 64 位 Windows PowerShell 5.1 桥接脚本，已在本机 **V16 / V17 / V20 / V21** 四个版本逐版本真机验证（各 36 项端到端断言 + 协议冒烟 55/55）。

> 这是本地工程自动化工具，不连接公网服务；只能操作**运行它的那台 Windows 机器**上已安装的 TIA Portal。

## 前置条件

1. Windows + 本机安装 TIA Portal V16 / V17 / V20 / V21，安装时勾选 **TIA Portal Openness** 选件（免费，无需单独许可证）。
2. 当前 Windows 用户加入本地组 **`Siemens TIA Openness`**；V17 及以上还需 **`Siemens TIA Engineer`**。
3. **注销并重新登录**（关键：Windows 令牌在登录时生成，加组不重登不生效）。
4. 64 位 Windows PowerShell 5.1（系统自带）、Node.js >= 18。
5. V20/V21 启动 Portal 实例可能需要管理员完整令牌，即**以管理员身份运行客户端**。
6. 首次连接时在 TIA Portal 弹出的 Openness 防火墙提示中选「允许」。

装好后先调用 `tia_probe_environment`，一次性核对版本、PublicAPI、组权限与提权状态（重点看 `tokenHasOpennessGroup`），比盲试快得多。

## 安装方式

### A. 直接从这个 GitHub 仓库安装（推荐，无需 npm 发布）

仓库根有 `package.json` + `bin`，所以 npm 的 git spec 可直接执行：

```bash
npx -y github:xiaomihu-x/tia-portal-openness-mcp
# 锁版本更稳：npx -y github:xiaomihu-x/tia-portal-openness-mcp#v1.2.0
```

在 WorkBuddy 的「连接器 / 插件 → 自定义连接器」里粘（仓库地址已按 `xiaomihu-x/tia-portal-openness-mcp` 填好）：

```json
{
  "connector:tia-portal-openness": {
    "type": "stdio",
    "command": "npx",
    "args": ["-y", "github:xiaomihu-x/tia-portal-openness-mcp#v1.2.0"],
    "timeout": 600000,
    "disabled": false
  }
}
```

然后**完全退出并重启** WorkBuddy，在连接器页信任/启用。首次启动要 clone 仓库 + 安装依赖，会慢一些。

> `timeout: 600000` 不要省：Portal 冷启动单次调用需 30–300 秒，MCP 默认 30 秒必超时。
>
> **私有仓库注意**：若仓库是 private，`npx github:` 会在 clone 阶段失败，需要本机先登录 GitHub（凭据管理器 / `gh auth login` / `GITHUB_TOKEN`），或把使用者加为 collaborator。想让朋友免登录直接安装，请把仓库设为 public。

### A2. 从 Gitee 私有仓库安装（国内访问）

Gitee 同步镜像：`https://gitee.com/xiaomihu-x/tia-portal-openness-mcp`（私有仓库，需先获得仓库访问权限）。

npm 不支持 `gitee:` 简写，要用完整的 `git+https` spec：

```bash
npx -y git+https://gitee.com/xiaomihu-x/tia-portal-openness-mcp.git#v1.2.0
```

WorkBuddy 自定义连接器配置：

```json
{
  "connector:tia-portal-openness": {
    "type": "stdio",
    "command": "npx",
    "args": ["-y", "git+https://gitee.com/xiaomihu-x/tia-portal-openness-mcp.git#v1.2.0"],
    "timeout": 600000,
    "disabled": false
  }
}
```

私有仓库认证：先在 Windows 凭据管理器保存 Gitee 凭据（用户名 = Gitee 登录名，密码 = Gitee 私人令牌，令牌需 `projects` 权限）：

```bash
git config --global credential.helper manager
git clone https://gitee.com/xiaomihu-x/tia-portal-openness-mcp.git
```

若 WorkBuddy 以无 shell 的方式启动 `npx` 报 `ENOENT`，把 `command` 改成 WorkBuddy 自带的 `node.exe`，`args` 改成 `["<npm 目录>\\npm-cli.js", "exec", "--yes", "--package=git+https://gitee.com/xiaomihu-x/tia-portal-openness-mcp.git#v1.2.0", "--", "tia-portal-openness-mcp"]`。

### B. clone 到本地，用固定路径

```bash
git clone https://github.com/xiaomihu-x/tia-portal-openness-mcp.git
cd REPO && npm install
```

配置改成：

```json
{
  "connector:tia-portal-openness": {
    "type": "stdio",
    "command": "C:\\Program Files\\nodejs\\node.exe",
    "args": ["D:\\path\\to\\REPO\\server\\bin\\entry.mjs"],
    "timeout": 600000,
    "disabled": false
  }
}
```

`command` 用 WorkBuddy 自带的 Node 也可以。同样支持 `scripts/install.mjs` 自动写入：

```bash
node scripts/install.mjs            # 预演，不写文件
node scripts/install.mjs --write    # 备份后写入 ~/.workbuddy/connectors/default/mcp.json
node scripts/install.mjs --mode npm --write   # 改用 npm 包形态
node scripts/install.mjs --remove --write     # 卸载该条目
```

### C. 已发布到 npm 时

如果维护者已发布 `tia-portal-openness-mcp`，把 `args` 换成 `["-y", "tia-portal-openness-mcp@latest"]` 即可，见 `connectors/tia-portal-openness/mcp.json`。

## 自检与回归

```bash
npm run smoke                          # 协议级冒烟（55 项，含负例）
node scripts/compat-matrix.mjs         # 只读体检：列出各版本程序集/类型/签名能力矩阵
node scripts/verify-all-versions.mjs   # 对本机每个 Portal 版本跑 4 套端到端验证（36 项/版）
```

后两个会真实启动 Portal 并创建测试工程，需要管理员权限、耗时约 10 分钟/版本，结果写入 `output/`。详见 `docs/VALIDATION.md`。

## 能力（19 个工具）

只读：`tia_probe_environment`、`tia_list_instances`、`tia_list_projects`、`tia_get_project_info`、`tia_list_devices`、`tia_list_device_types`、`tia_list_blocks`、`tia_read_block_source`

写操作（需 `confirm=true`）：`tia_create_project`、`tia_open_project`、`tia_add_device`、`tia_import_scl`、`tia_create_block`、`tia_delete_block`、`tia_export_block`、`tia_compile`、`tia_save_project`、`tia_close_project`、`tia_download`

核心编程路径是 `tia_import_scl`：把 `.scl` 文件创建为外部源并**从源生成块**，这是 Openness 官方唯一可编程写代码的方式。详细路由、参数与错误恢复见 `connectors/tia-portal-openness/skills/tia-portal-openness/SKILL.md`。

## 边界与安全

- Openness 是工程自动化 API，**不能读写 PLC 实时变量**（那用 OPC UA / S7 协议）；不支持逐行编辑 LAD/FBD/STL，也不支持切换 CPU RUN/STOP。
- 所有会修改工程或下载到 PLC 的工具默认只返回预览，`confirm=true` 才执行；`tia_delete_block`（不可逆）与 `tia_download`（影响现场设备）执行前务必人工复核目标。
- `tia_download` 在本项目验证中**只验证确认门**，未对真实 PLC 执行下载。

## 版本兼容矩阵

| | V16 | V17 | V20 | V21 |
|---|---|---|---|---|
| 程序集布局 | 单体 | 单体 | 单体 | 模块化（`net48`） |
| `tia_list_device_types`（硬件目录） | 不支持 | 不支持 | 支持 | 支持 |
| `tia_add_device` 默认 CPU | 支持 | 支持 | 支持 | 支持 |
| 其余 17 个工具（真机端到端） | 全通过 | 全通过 | 全通过 | 全通过 |

V16/V17 请用 `typeIdentifier`（如 `OrderNumber:6ES7 511-1AK02-0AB0/V2.8`）直接添加 CPU；V20/V21 可先搜索硬件目录。**多版本共存时每次调用显式传 `version`**。

V17 的连接曾因 Openness 客户端惰性解析 `Bin\PublicAPI\Client|Server` 下的 marshaller hook 失败，桥接已针对**单体程序集版本**注册 `AppDomain.AssemblyResolve` 回退目录；模块化 V21 不能注册（会触发解析递归导致 `0xC00000FD` 栈溢出），已按版本隔离。

## 目录结构

```
package.json                 根级 npx 入口（bin -> server/bin/entry.mjs）
server/                      MCP 服务端 Node 源码 + OpennessBridge.ps1
connectors/tia-portal-openness/  连接器上架形态包（plugin.json / mcp.json / SKILL.md / 图标）
scripts/                     安装、体检与多版本验证脚本
tests/smoke.mjs              协议冒烟
docs/VALIDATION.md           四版本验证结论
```

## 许可

MIT，见 `LICENSE`。西门子、TIA Portal、Openness 为 Siemens AG 商标；本项目与其无隶属关系。
