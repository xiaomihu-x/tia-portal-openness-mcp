# 变更日志

## 1.2.0

- **完成 V16 / V17 / V20 / V21 全版本兼容性验证**：新增只读 `compat_report` 桥接动作与 `scripts/compat-matrix.mjs`、`scripts/verify-all-versions.mjs`，可自动发现本机 Portal 版本并逐版本跑完整接口回归。
- 修复 **V17 无法连接 Portal**（`NonRecoverableException: Connection to TiaPortal failed.`）：**仅对单体程序集版本（V16/V17/V20）**注册 `AppDomain.AssemblyResolve`，把 `PublicAPI\Vxx`、`Bin\PublicAPI`、`Bin\PublicAPI\<api>` 及 `Client`/`Server`/`AddIn` 作为依赖回退目录并预加载；解决 Openness 客户端惰性解析 `ClientAdapter.MarshallerHook*.dll` 失败（西门子官方 FAQ 109038214 所述问题）。模块化 V21 走原有加载路径——在 V21 注册同一解析器会触发解析递归并让桥接进程以 `STATUS_STACK_OVERFLOW (0xC00000FD)` 崩溃，已按版本隔离。
- 修正 Openness 用户组探测：实际组名为 `Siemens TIA Engineer`（旧写 `TIA Engineer`），改为候选名探测并返回 `actualName`，`existsInSam`/`presentInToken` 现在准确。
- 连接失败时输出完整 InnerException 链与版本/模式，便于定位版本特异的握手故障；`hints` 与错误提示同步更新为 V17+ 需 `Siemens TIA Engineer`、V20/V21 可能需管理员完整令牌。
- 明确版本差异：V16/V17 无 `HardwareCatalog`，`tia_list_device_types` 会返回明确的「不提供 HardwareCatalog」，此时直接用 `typeIdentifier` 调 `tia_add_device`；V20/V21 支持硬件目录搜索。
- `version` 参数文档覆盖 V16–V21，多版本共存时建议显式指定。
- 本机 4 个版本各 36 项断言全通过（端到端流程 10/10、接口 11/11、补充接口 9/9、块操作 6/6），协议级冒烟 55/55；19 个工具中 18 个真实调用成功，`tia_download` 仅验证确认门（无真实 PLC 硬件）。

## 1.1.0

- 新增 `tia_list_device_types`（搜索硬件目录取 typeIdentifier）与 `tia_add_device`（向工程添加 CPU/设备），打通「新建空工程 → 添加 PLC → 导入 SCL/建块/编译」完整链路。工具总数 17 → 19。
- 修复 V21 真实运行中的多处 API 映射错误：PLC 发现用 `HW.Features.SoftwareContainer`；导出用 `Siemens.Engineering.ExportOptions` + 目标为文件路径；`CreateFromFile(name, path)` 双字符串；`GenerateBlocksFromSource()` 在源对象上调用、枚举为 `GenerateBlockOption(KeepOnError)`；`ExternalSources` 必须在活动对象上链式访问（中间变量会得到 null）。
- `read_block_source`/`export_block` 导出前在同一进程自动编译，解决「每次调用独立进程、编译状态不落盘导致导出失败」。
- `import_scl`/`create_block`/`delete_block`/`add_device` 新增 `save` 参数，可在同进程立即保存，解决跨进程改动丢失。
- `create_project` 用强类型 `DirectoryInfo` + `Create(DirectoryInfo, String)`；编译消息循环增加 null 防护。
- 真机 V21 端到端验证 10/10、补充接口 9/9、块操作 6/6、冒烟测试 55/55 全部通过；已真实创建并打开 `WorkBuddyDemo.ap21`。

## 1.0.0

- 首发：本地 stdio MCP 服务（Node.js + @modelcontextprotocol/sdk），驱动 TIA Portal Openness API。
- 17 个工具：环境探测、实例/工程/设备/块发现、块源码读取、SCL 导入生成块、XML 模板建块、删除块、导出块、编译、保存、关闭、下载到 PLC。
- TIA Portal 版本自动检测（V14 SP1–V21），V21 模块化程序集单独处理。
- 所有写操作强制 `confirm=true` 确认门；下载与删除块额外高风险标注。
- 错误恢复提示覆盖权限组、令牌未刷新、程序集加载、编译服务、ExclusiveAccess、首次授权等场景。
