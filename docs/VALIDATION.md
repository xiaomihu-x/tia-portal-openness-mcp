# 验证与兼容性结论

## 验证方法

`scripts/verify-all-versions.mjs` 通过 `tia_probe_environment` 自动发现本机已安装的 Portal 版本，对每个版本依次跑 4 套断言（共 36 项），并跑一次全局协议冒烟（55 项）：

| 套件 | 断言 | 覆盖 |
|---|---|---|
| workflow | 10 | 创建工程、加 CPU、导入 SCL 生成块、编译、保存、打开、关闭 |
| interfaces | 11 | 探测、实例/工程/设备/块发现、读取源码 |
| supplemental | 9 | 信息查询、错误恢复、权限提示、`list_device_types`（版本相关） |
| blockops | 6 | 导出 XML、建块、删块、编译明细、确认门 |

每套都走 MCP 协议与 `confirm` 确认门，是真实 Openness 调用，不是 mock。单次调用 14–57 秒（Portal 冷启动），单版本全套约 9–11 分钟。

## 结果（1.2.0）

| 版本 | workflow | interfaces | supplemental | blockops | 合计 |
|---|---|---|---|---|---|
| V16 | 10/10 | 11/11 | 9/9 | 6/6 | **36/36** |
| V17 | 10/10 | 11/11 | 9/9 | 6/6 | **36/36** |
| V20 | 10/10 | 11/11 | 9/9 | 6/6 | **36/36** |
| V21 | 10/10 | 11/11 | 9/9 | 6/6 | **36/36** |

协议冒烟 55/55；19 个工具中 18 个真实调用成功，`tia_download` 仅验证高风险确认门（无真实 PLC 硬件，不建议在无防护的现场设备上测试）。

完整回归复跑一次：16 个套件 passed/total/exit 与首轮完全一致，16 个 stderr 日志均为 0 字节，无 `[FAIL]`、无 `0xC00000FD` / `Connection to TiaPortal failed`。

## 只读能力矩阵（`scripts/compat-matrix.mjs`）

- **程序集布局**：V16/V17/V20 = monolithic（`PublicAPI\Vxx\Siemens.Engineering.dll` + `Bin\PublicAPI\Vxx\Siemens.Automation.Opns.ObjectModel.Impl.dll`）；V21 = modular（`PublicAPI\V21\net48\Siemens.Engineering.Base.dll` 等 18 个）。
- **关键类型全版本一致**：`HW.Features.SoftwareContainer`、`Compiler.ICompilable`、`Download.DownloadProvider`、`ExportOptions`、`ImportOptions`、`SW.ExternalSources.GenerateBlockOption`、`PlcBlockComposition`、`PlcExternalSourceComposition`、`TiaPortalMode`。旧候选名（`SW.SoftwareContainer`、`ICompileProvider`、`GenerateBlockOptions` 等）实际不存在，仅为容错保留。
- **签名差异**：`Blocks.Import(FileInfo, ImportOptions)` 4 版一致（V20/V21 的 `Export` 另有 3 参带 `DocumentInfoOptions` 重载）；`ExternalSources.CreateFromFile(string,string)` 4 版一致；`GenerateBlocksFromSource` V16 只有 2 个重载、V17+ 有 4 个，桥接按参数个数匹配 1 参 `GenerateBlockOption` 重载，全版本可用。
- **HardwareCatalog**：V16/V17 无，V20/V21 有。前两版 `tia_list_device_types` 明确返回「不提供 HardwareCatalog」，应直接用 `typeIdentifier` 调 `tia_add_device`。
- **Openness 组名**：实际为 `Siemens TIA Engineer`（旧文档简称 `TIA Engineer`）。

## 版本特异问题与处理

| 问题 | 处理 |
|---|---|
| V17 构造 `TiaPortal` 报 `NonRecoverableException: Connection to TiaPortal failed.`（headless/visible 都失败） | Openness 客户端在 PowerShell 5.1 内惰性解析 `Bin\PublicAPI\Client` / `Server` 下的 `Siemens.Engineering.ClientAdapter.MarshallerHook*.dll`，默认 .NET probing 不含 Portal 安装树。`Import-OpennessAssemblies` 增加 `Register-AssemblyResolver`，把 `PublicAPI\Vxx`、`Bin\PublicAPI`、`Bin\PublicAPI\<api>`、`Client`、`Server`、`AddIn` 作为回退目录并预加载。 |
| 上述解析器让 V21 桥接进程 `STATUS_STACK_OVERFLOW (0xC00000FD)` 崩溃 | 模块化 V21 的程序集图由 Siemens 自己的 loader 解析，额外回调造成递归。改为 `if (-not $api.modular)`，**只对单体版本注册**。 |
| V21 需管理员完整令牌 | UAC 过滤令牌下 `CreateInstance(TiaPortalMode)` 报 "The requested operation requires elevation"；V16 不需要。`list_instances` / `list_projects` 等不启动 Portal 的只读接口在非提权下仍可用。 |
| Windows PowerShell `-File` 会把 JSON 里的 `D:\path` 变形 | 桥接改用环境变量传 action/params/version/mode，并对路径做 `Normalize-WinPath`。 |
| 每次调用是独立进程，编译状态与改动不落盘 | `read_block_source` / `export_block` 导出前进程内编译；写操作提供 `save` 参数立即落盘。 |

`Connect-Tia` 的 `CreateInstance` 失败时会输出完整 InnerException 链与版本/模式，便于定位版本特异的握手故障。

## 环境提示

- 桥接脚本为 UTF-8 **带 BOM**（PowerShell 5.1 解析中文必需），stdout/stderr 强制 UTF-8；`entry.mjs` 保持 LF + shebang。
- 需 64 位 PowerShell 5.1；32 位宿主会程序集加载失败。
- 加入 `Siemens TIA Openness` / `Siemens TIA Engineer` 组后必须**注销重登**才能刷新令牌；`GetProcesses()` 能跑不代表权限已生效。
