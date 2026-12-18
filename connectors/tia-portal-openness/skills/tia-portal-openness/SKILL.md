---
name: tia-portal-openness
description: 用自然语言驱动本机 TIA Portal（Openness API）做 PLC 编程：探测环境、列出工程、管理设备与程序块、读取块源码、导入 SCL 生成块、编译、保存、下载。涉及修改工程或下载到 PLC 时先预览再确认。
metadata:
  ai.workbuddy.description_zh: 控制本机 TIA Portal 做 PLC 编程：探测环境、查工程与设备、读写程序块、导入 SCL 生成块、编译、保存、下载；所有写操作先确认。
  ai.workbuddy.description_en: Drive a local TIA Portal for PLC programming — probe environment, inspect projects/devices/blocks, import SCL, compile, save, download. All writes require confirmation.
  ai.workbuddy.version: 1.2.0
  ai.workbuddy.author: WorkBuddy
---

# TIA Portal Openness 连接器

通过西门子 **TIA Portal Openness API** 控制**本机**安装的 TIA Portal（支持 V16 / V17 / V20 / V21），完成 PLC 工程与程序的自动化操作。所有操作经本地 stdio MCP 服务调用 PowerShell 桥接脚本实现，写操作有强制确认门。

## 关键边界（先读）

- 只操作**本机**工程与已安装软件，不联网、不碰云端。
- Openness 是**工程自动化** API，不是 PLC 通信协议：**无法读写 PLC 实时变量或在线监控**，那要走 OPC UA / S7 协议。
- **不支持逐行编辑 LAD/FBD/STL**。生成 PLC 代码的唯一官方路径是：**外部 `.scl` 源文件 → 导入 → 从源生成块**。
- 下载到真实 PLC 属于高风险操作，可能造成现场停机。

## 什么时候调哪个工具（路由表）

| 用户意图 | 先调 | 再调 |
|---|---|---|
| 「能不能连 TIA / 装了哪版 / 权限够吗」 | `tia_probe_environment` | 若权限组不在令牌里，提示用户注销重登 |
| 「有哪些 TIA 实例 / 附着到哪个」 | `tia_list_instances` | 后续工具按需传 `version`、`mode=attach` |
| 「有哪些工程」 | `tia_list_projects` | `tia_open_project`（需确认） |
| 「新建工程」 | `tia_create_project`（需确认，可带 `save`） | `tia_add_device`（需确认） |
| 「打开某工程 / 看看工程」 | `tia_open_project`（需确认） | `tia_get_project_info` |
| 「有哪些设备 / 模块」 | `tia_list_devices` | — |
| 「往工程里加 PLC/CPU」 | `tia_list_device_types`（查 typeIdentifier） | `tia_add_device`（需确认，带 `save`） |
| 「有哪些程序块 / FB/FC/DB 有哪些」 | `tia_list_blocks` | `tia_read_block_source` |
| 「读某块的代码 / 导出某块」 | `tia_read_block_source`（看文本）或 `tia_export_block`（落盘，需确认） | — |
| 「写一段 SCL / 导入程序生成块」 | `tia_import_scl`（需确认） | `tia_compile`（需确认） |
| 「用模板建一个 FB/DB」 | `tia_create_block`（需确认） | `tia_compile`（需确认） |
| 「删掉某个块」 | `tia_delete_block`（需确认，不可逆） | `tia_compile`（需确认） |
| 「编译 / 有没有错误」 | `tia_compile`（需确认） | 有错先读错误、改源码重导 |
| 「保存工程」 | `tia_save_project`（需确认） | — |
| 「下载到 PLC」 | `tia_compile`（需确认）确认 0 错误 → `tia_download`（需确认） | 下载前必须向用户复述目标 PLC 与风险 |
| 「关闭工程」 | `tia_save_project`（先保存）→ `tia_close_project`（需确认） | — |

## 工具分组

### A. 环境与发现（只读，无副作用）

- **tia_probe_environment**：探测本机 TIA Portal 安装、PublicAPI 目录、运行进程、Openness 用户组与其是否在**当前令牌**中。任何连接类工具之前先调它。注意：`groupInSam` 为真但 `presentInToken` 为假时，说明用户加入组后还没注销重登，连接会失败——务必提醒。
- **tia_list_instances**：列出可被 Openness 附着的 TIA Portal 实例（PID、工程路径）。决定 `attach` 目标。
- **tia_list_projects**：列磁盘目录里的 `.apXX` 工程 + 当前已打开工程。传 `folder` 可指定扫描目录，`recursive` 控制是否递归。
- **tia_get_project_info**：返回工程名、路径、设备与 PLC 列表。确认操作目标。
- **tia_list_devices**：返回设备树（设备、设备项/模块及类型标识）。
- **tia_list_device_types**：在本机硬件目录按关键词（如 `CPU 1511`、`S7-1500`）搜索设备的 `typeIdentifier`，供 `tia_add_device` 使用。只读，不需要打开工程。**V16/V17 的 Openness 无 `HardwareCatalog`，此工具在两版上明确报「不提供 HardwareCatalog」**，直接给 `tia_add_device` 传 `typeIdentifier` 即可。
- **tia_list_blocks**：返回指定 PLC 的全部块（名称、类型、块号）。
- **tia_read_block_source**：把块导出为 XML 并**返回文本内容**（导出到临时目录并自动清理，不改工程）。用于阅读/分析代码。导出前会**在同一进程内先编译**，因为 TIA 要求块处于已编译状态才能导出，而编译状态不会随 `save` 落盘。

### B. 写操作（全部需 `confirm=true` 才执行）

所有写工具默认返回 `status: "confirmation_required"` 的**预览**，不执行任何修改。只有当用户确认后、用**完全相同参数**并设 `confirm=true` 重新调用才真正执行。

- **tia_create_project**：新建工程（目录 + 名称），可选 `save`。**空工程没有 PLC**，紧接着须用 `tia_add_device` 加一个 CPU 才能导入 SCL/建块/编译。
- **tia_add_device**：向工程添加设备（通常是 CPU），从而创建 `PlcSoftware` 容器。`typeIdentifier` 用 `tia_list_device_types` 查；省略则用默认 S7-1500 CPU 1511-1 PN。建议带 `save:true` 让设备落盘。
- **tia_open_project**：在 TIA 实例中打开工程，改变会话状态。
- **tia_import_scl**：核心编程路径。把 `.scl` 文件创建为外部源并**从源生成块**。`sourceFiles` 是绝对路径数组。V16–V21 均用 `CreateFromFile(name, path)` + `GenerateBlocksFromSource()`。**强烈建议带 `save:true`**——每个工具调用是独立进程，不保存则生成的块在进程退出后丢失。生成后应编译。
- **tia_create_block**：用 TIA 导出的 SimaticML XML 模板创建块并命名。适合批量复制标准块。可带 `save:true`。
- **tia_export_block**：把块导出 XML 到指定目录（写磁盘）。导出前会自动编译。
- **tia_delete_block**：删除块，**不可逆**，在 ExclusiveAccess 下执行。可带 `save:true`。
- **tia_compile**：通过 `ICompilable` 服务编译，返回错误/警告数量与明细。
- **tia_save_project**：保存工程到磁盘。
- **tia_close_project**：关闭工程（**不自动保存**，需先单独保存）。
- **tia_download**：**高风险**。通过 `DownloadProvider` 下载到真实 PLC，会改变现场设备。执行前必须：① 编译 0 错误；② 向用户复述目标 PLC 与风险并取得明确同意；③ 才设 `confirm=true`。

### C. 通用参数

- `version`：目标版本如 `V16`/`V17`/`V20`/`V21`（V16–V21 全兼容），默认 `auto`（自动选本机最高且匹配的 PublicAPI）。多版本共存时务必显式指定，避免 auto 选错版本导致工程升级弹窗。
- `mode`：`attach`（附着已运行实例，默认，不关界面）/ `headless`（无界面实例）/ `visible`（带界面实例）。
- `projectPath`：工程文件路径。省略时取当前实例中第一个已打开工程。
- `plcName`：PLC 名称或设备名。省略时取第一个 PLC。
- `confirm`：写操作安全门，默认 false。
- `save`：`create_project`/`add_device`/`import_scl`/`create_block`/`delete_block` 支持。因每个工具调用是**独立 PowerShell 进程**，改动默认只在该进程内存生效；设 `save:true` 会在同一进程内立即 `Save()` 落盘，供后续调用可见。连续多步写操作时应逐步带 `save:true`。

## 纪律

1. **不编造结果**：工具返回 `status: "error"` 时如实告知，不要凭空描述工程内容、块列表或编译结果。区分「工具返回的事实」与「你的推测」。
2. **前置检查**：首次使用或报权限/程序集错误时，先 `tia_probe_environment`，按 `hints` 引导用户。
3. **写操作两段式**：先不带 `confirm` 调用拿预览，向用户复述 `summary`；确认后再带 `confirm=true` 执行。不要跳过预览直接对写操作设 true，除非用户已明确授权同一操作。
4. **高风险二次确认**：`tia_delete_block` 与 `tia_download` 执行前必须显式复述不可逆/现场风险并取得同意。
5. **编译后再保存/下载**：`tia_import_scl`/`tia_create_block`/`tia_delete_block` 之后先 `tia_compile`，0 错误再保存或下载。
6. **失败不落盘**：编译有错时不要自动保存，保留工程原样，先把错误明细给用户。
7. **不猜测块/PLC 名**：用 `tia_list_blocks`/`tia_get_project_info` 拿到真实名称再操作。
8. **尊重现场**：下载前确认目标设备正确、现场安全；Openness 无独立 RUN/STOP API，下载流程可能触发模块启停。

## 异常与恢复

| 现象（错误 `kind`/message 关键词） | 处理 |
|---|---|
| `EngineeringSecurityException` / 权限 / Openness 组 | 确认用户属于 `Siemens TIA Openness` 组（V17 及以上另需 `Siemens TIA Engineer`），且**注销重新登录**使令牌生效；V20/V21 报 "requires elevation" 时还需以管理员身份启动客户端。`GetProcesses()` 能跑不代表权限已生效。 |
| 「没有运行中的 TIA Portal 实例」 | 让用户打开 TIA Portal，或把 `mode` 设为 `headless`/`visible`。 |
| 程序集加载失败 / `ReflectionTypeLoadException` | 确认 64 位 PowerShell 5.1；确认 `version` 与本机 Portal 版本一致；桥接脚本已预加载 `PublicAPI` 与 `Bin\PublicAPI` 依赖。V21 为模块化程序集，路径在 `PublicAPI\V21\net48`。 |
| `Connection to TiaPortal failed` / `0xC00000FD` 桥接崩溃 | 单体版本（V16/V17/V20）靠 `AssemblyResolve` 回退加载 `Client`/`Server` 下的 marshaller hook；模块化 V21 不注册该解析器（会递归栈溢出）。报此错时先用 `tia_probe_environment` 核对版本与组，再看桥接 stderr 的 InnerException 链。 |
| 「未找到 ICompilable」 | 编译服务挂在 `PlcSoftware`/`Device` 上，用接口 `ICompilable` 取服务，不要用 internal 的 `CompileProvider`。 |
| ExclusiveAccess / Transaction 报错 | 同一时刻只能有一个 ExclusiveAccess；确认无其他 Openness 客户端占用，稍后重试。 |
| 「CreateFromFile 重载」 | 桥接脚本会在 `string` 与 `FileInfo` 两种重载间重试；仍失败则说明该版本 ExternalSources API 不同，把错误原文反馈给用户以便调整脚本。 |
| 「导出失败 / Export 重载」 | 块只有在**当前进程已编译**时才能导出；桥接脚本在 `read_block_source`/`export_block` 内已自动编译。若仍失败，确认块名正确且编译无致命错误。 |
| 「ExternalSources 为 null」 | V21 上该组合属性必须**在活动对象上链式访问**（`plc.ExternalSourceGroup.ExternalSources.CreateFromFile(...)`），先存到中间变量会得到 null；桥接脚本已按链式调用处理。 |
| 「新建工程后没有 PLC / list_blocks 报未找到 PLC」 | 空工程无设备，先用 `tia_list_device_types` 查 CPU 的 `typeIdentifier`（V16/V17 无此 API，直接用默认 `OrderNumber:6ES7 511-1AK02-0AB0/V2.8`），再 `tia_add_device` 添加，再操作块。 |
| 改动在下次调用看不到 | 每个工具调用是独立进程；写操作须带 `save:true` 或随后单独 `tia_save_project`。 |
| 桥接超时 | 构建/编译大工程可能超过默认 600s；确认 TIA 未卡在弹窗（Openness 防火墙首次授权提示需在界面点允许）。 |

### Openness 首次连接授权

首次连接时 TIA Portal 会弹出 Openness 防火墙授权提示（允许一次 / 拒绝 / 始终允许）。连续拒绝三次会抛 `EngineeringSecurityException`。请在 TIA 界面选择允许。
