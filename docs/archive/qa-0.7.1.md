# GitGlass 0.7.1 稳定性验收

[历史资料](README.md) · [与 0.7.0 的性能对照](../size-and-performance.md#多仓库与大改动列表) · [0.7.0 线上升级记录](qa-0.7.0.md#正式发布与跨版本升级) · [恢复说明](../design.md#重启后继续工作)

本轮交付 Windows x64 本地候选。线上正式版本仍为 [v0.7.0](https://github.com/chukui2005/GitGlass/releases/tag/v0.7.0)。涉及 Git 写入的测试都使用临时仓库。测试窗口使用独立的用户数据目录。

## 从工作流验收

1. **选中原文件**　在 10,001 个跟踪文件的大仓库中加载 3,002 行状态。未暂存区挂载第一页 100 行，暂存区 1 行。交互测试覆盖路径搜索、跨页勾选和刷新。刷新后移除失效项。一次选择超过 200 个文件或路径总长超过 8,192 个字符时，整批暂停，提示缩小选择范围。
2. **检查路径歧义**　用真实 Git 同时创建 `note[1].js` 和 `note1.js`。前者在 0.7.0 会被解释为路径模式，可能影响另一个文件。候选版的命令预览和执行对这类路径使用 `--literal-pathspecs`。验证单选、批量暂存和取消暂存，另用 `report[2].txt` 和 `report2.txt` 检查丢弃预览与确认。未选文件及其索引内容不变。单文件历史不会混入相似文件的提交或差异。
3. **切换和恢复目录**　64 个同名标签中首尾两个在线。另在离线场景中点击失效标签，选取只读草稿。原目录断开或被替换时，当前仓库和监听器归属不变。重新连接原工作树后可以重试。关闭当前标签时跳过失效邻居，全部不可用时保留当前标签。
4. **验证 Windows 会话**　分别使用关闭恢复、只保存标签和受保护的草稿恢复。测试修改后立即退出、文件损坏、系统保护失败、延迟写入和显式清除。真实窗口验证最后一次中文输入、旧格式迁移、替换目录、只保存视图和清除损坏记录。用存储测试替身模拟账户不匹配和写入故障。
5. **验证更新交接**　用真实更新组件读取本地测试源，下载并校验测试载荷，离线读取缓存。仅拦截启动安装器和退出动作。另用真实 Electron 进程重启，确认更新草稿在离线时保留、回到原仓库后才消费。篡改保护内容时，需要再次确认才能清除。检查缓存失败或准备草稿失败都不会清除上次未交付的记录。

## OpenSpec 对照

| 需求 | 实现 | 验收证据 |
| --- | --- | --- |
| [大改动列表](../../openspec/specs/repository-access/spec.md#requirement-大改动列表) · 5 个场景 | [文件分段和批量选择](../../src/workbench-ui.jsx) 483–647 行、[Git 参数](../../electron/file-args.mjs) | [翻页、筛选、跨页勾选、刷新和切回](../../tests/ui/file-paging.test.mjs) · [真实 Git 与匹配符](../../tests/integration/batch-stage.integration.test.cjs) · [单文件历史](../../tests/integration/history-review.integration.test.cjs) |
| [工作树异常复查](../../openspec/specs/linked-worktrees/spec.md#requirement-工作树异常复查) · 3 个场景 | [目录和双向指针验证](../../electron/worktree-inventory.cjs) 111 行起、[复查入口](../../src/worktree-dialog.jsx) | [失效登记、离线与指针失配](../../tests/integration/worktree-inventory.integration.test.cjs) · [复查成功和失败](../../tests/ui/worktree-dialog.test.mjs) |
| [本地恢复范围](../../openspec/specs/workspace-sessions/spec.md#requirement-本地恢复范围) · 4 个场景 | [会话格式](../../electron/session-format.cjs) 28–100 行、[Windows 保护](../../electron/draft-protection.cjs)、[恢复设置](../../src/settings-dialog.jsx) | [模式、迁移、解密错误与并发保存](../../tests/unit/workspace-session.test.cjs) · [双语设置](../../tests/ui/workspace-sessions.test.mjs) |
| [离线标签恢复](../../openspec/specs/workspace-sessions/spec.md#requirement-离线标签恢复) · 4 个场景 | [目录身份和关闭候选](../../electron/repository-context.cjs) 75–131 行、[失效标签](../../src/workspace-tabs.jsx) 221 行起 | [替换、复查、关闭失败与邻居选择](../../tests/integration/repository-context.integration.test.cjs) · [重连原目录](../../tests/ui/workspace-main.test.cjs) |
| [可选的本地恢复](../../openspec/specs/workspace-sessions/spec.md#requirement-可选的本地恢复) · 3 个场景 | [顺序保存和停用](../../electron/workspace-session.cjs) 146–212 行、[退出保护](../../electron/workspace-exit.cjs) | [正常退出和保存失败](../../tests/unit/workspace-exit.test.cjs) · [普通与更新恢复](../../tests/ui/workspace-main.test.cjs) |
| [重启草稿保护](../../openspec/specs/application-updates/spec.md#requirement-重启草稿保护) · 3 个场景 | [交接与确认](../../electron/update-recovery.cjs) 55–164 行、[安装前检查](../../electron/update-service.cjs) | [正常交接、离线与失败](../../tests/unit/update-recovery.test.cjs) · [安装时机](../../tests/unit/update-service.test.cjs) · [下载和用户界面](../../tests/ui/update-ui.test.cjs) |

### 核验结论

| 维度 | 结论 |
| --- | --- |
| 完整性 | [14 项任务](../../openspec/changes/archive/2026-12-27-stabilize-workspace-recovery/tasks.md)全部完成。四份现行规范新增五条需求、修订一条，无删除或改名。 |
| 正确性 | 六条需求、22 个场景均有实现与通过的测试。按上表逐个场景核对了 38 个不同的测试用例。 |
| 一致性 | 与[设计决策](../../openspec/changes/archive/2026-12-27-stabilize-workspace-recovery/design.md)一致。主进程核验身份和持久化，界面只保留当前页控件，更新草稿单独交接。未新增运行时依赖。 |

规范检查、场景核验与实现复查全部通过，无阻塞问题或未核验项。测试环境和保护范围的限制见[复测与边界](#复测与边界)。

## 会话文件边界

在独立的 Windows Electron 进程中载入候选包的会话模块与系统保护接口。使用 64 个标签，逐一比对恢复出的完整多行草稿，其中一份恰好为 65,536 个 UTF-16 码元。

- 第 65 个标签、65,537 个码元的草稿、保护和编码后超过 2 MiB 的会话都会触发保存失败。三次失败均保留原文件的全部字节，窗口中仍可取回草稿。
- 在同一账户的另一份空配置中单独打开会话文件，读取失败，尝试启用两种保存模式均未覆盖原件。在原配置中正常重启后可逐份恢复。
- 切换到只保存标签后，下一进程恢复标签和视图，所有普通草稿为空。再次开启草稿保存后连续编辑 30 次，在写入未完成时停用。等过自动保存时间，文件没有重建。

## 退出保存回归

打包版复现了页面调用 `window.close()` 后最后一次编辑丢失的问题。主进程已收到输入，但 Windows 上此路径可能不触发原生 `BrowserWindow` 的 `close` 事件。现在，主进程在最后一个窗口销毁后检查待保存的会话。保存失败时可重试，只有明确放弃才会丢弃修改。原生关闭失败时仍可返回工作台复制草稿。

[真实窗口探针](../../tests/support/workspace-window.cjs)在一次启动中调用 `app.quit()`，在下次启动核对草稿并立即编辑，再由页面关闭窗口。随后替换目录并重启，确认只读草稿仍是最后一次编辑，恢复原目录后才能继续写入。另用原生窗口关闭验证只保存标签模式下的历史视图。

## 性能与体积

两版各运行三次五轮。15 次大仓库刷新中位数由 1,486 ms 降至 888 ms，切回大仓库由 1,904 ms 降至 976 ms。五轮后渲染进程工作集中位数由 614 MiB 降至 217 MiB。候选版另连续运行 15 轮，结束时为 219 MiB。两仓库的 HEAD、索引原始字节和文件内容全部通过比对。详细条件、范围和复测命令见[性能记录](../size-and-performance.md#多仓库与大改动列表)。

Vite 仍使用默认 500 kB 警告阈值。入口脚本由 712.09 kB 降至 268.31 kB。按首页实际依赖计算，中文脚本减少 19.6%，英文脚本增加 1.4%。首次打开设置、克隆和工作树面板时加载对应代码。真实窗口模拟一次加载失败，验证重试、焦点、双语显示与草稿保留。

## Windows 候选包

使用与 CI 相同的 Node.js 22.12.0，在独立的干净检出目录中构建。应用代码对应 `b668a70`，预验收临时提交只更新版本文件和变更日志。验收归档后从本地发布分支重新构建最终候选。重新打包时，安装包的时间戳和分块可能改变，请按同一目录的清单核验。

| 检查 | 结果 |
| --- | --- |
| 发布文件 | 仅交付 x64 安装程序、ZIP、安装程序的 `.blockmap`、`latest.yml` 和 `SHA256SUMS.txt`。比对两个程序的版本、SHA-256、更新清单的 SHA-512 和长度，重新计算完整分块表。 |
| 应用内容 | ZIP 解出 20 个文件，安装程序的应用载荷解出 21 个文件。共有文件与 `win-unpacked` 相同。额外的 `elevate.exe` 与打包工具的源文件一致。检查 `app.asar` 中 64 个应用文件、版本、主入口及语言资源。 |
| 四次连续启动 | 用同一隔离配置启动正式版 0.7.0 ZIP、候选 ZIP、候选 NSIS 中的应用、候选 ZIP。验证旧版两份草稿迁移、中英文切换、最后一次输入、只恢复标签和停用清除。每次关闭后比对两个仓库的 HEAD、索引和工作区文件。 |
| 实际外壳 | 用 [Electron 外壳测试](../../tests/ui/electron-shell.test.cjs)检查进程名、版本、自绘标题栏、系统窗口控制区和原生菜单状态。 |
| 更新兼容性 | 读取正式版 0.7.0 的更新组件，用本地 HTTP 源提供新清单、两版分块表和候选安装程序。缓存中预先放入已校验的 0.7.0 安装程序。停服后复验缓存，检查安装参数和旧版重启草稿迁移。拦截安装程序的启动和旧版退出。 |

预验收时，组件发起 6 次范围请求，传输 1,050,492 字节安装程序数据。计入清单和两版分块表后，响应正文共 1,276,492 字节。重建结果与 107,257,686 字节的预验收安装程序逐字节相同。差分下载取决于旧安装程序缓存、服务端能力和构建产物，这个数字仅适用于本次测试。

从空缓存重新检查时，更新组件改为下载完整安装程序，结果与原件一致。在显示就绪后断开测试源，将临时缓存的安装程序截短 256 字节，再触发安装。二次校验拒绝损坏的文件，清除失效下载记录，未启动安装程序、未写入重启草稿，应用保持运行。

用同一解包目录各启动 5 次，进程创建到 `ready-to-show` 的中位数为 602 ms（便携模式）和 591 ms（临时启用安装标记）。两组取值区间有重叠，此时没有打开大仓库。测量结束后检查安装标记已移除。本轮没有在用户系统安装 0.7.1，也没有向线上更新源发布候选包。真实安装与线上升级的证据见 [0.6.14 到 0.7.0](qa-0.7.0.md#正式发布与跨版本升级)。

## 回归结果

在 Windows 11 x64、Git 2.45.1、Node.js 22.12.0 和 Electron 45.2.3 环境中，使用干净检出和锁定依赖。ESLint、TypeScript、Vite 生产构建及 144 个测试文件通过。1,543 项测试全部通过，包含真实 Git、双语窗口和已打包 EXE 检查。测试目录来自 `8d531ee`，另在独立目录中生成 0.7.1 版本文件。已核对测试程序与预验收包的 `app.asar` 摘要一致。

| 行 | 语句 | 函数 | 分支 |
| ---: | ---: | ---: | ---: |
| 87.43% | 84.59% | 86.79% | 74.89% |

覆盖率按 [Vite 测试配置](../../vite.config.mjs)计算。`electron/main.cjs` 和 `electron/preload.cjs` 运行在子进程中，另用真实窗口检查。验证中修正了两条测试的环境依赖。交互式变基现在逐项比对八个实际参数，并单独检查不含临时目录前缀的长度。Windows 菜单检查聚焦导入和平台条件，再通过打包后的实际菜单状态确认结果。

## 复测与边界

在包含 0.7.1 版本文件的独立检出目录中执行，避免覆盖其他版本的发布文件。打包后运行覆盖率测试能一并执行依赖实际 EXE 的外壳测试。

```powershell
npm ci
npm run prepare:electron
npm run lint
npm run typecheck
npm run dist:win
$env:TAG_NAME = 'v0.7.1'
npm run verify:release
npm run test:coverage
npm run report:size
npm run report:startup -- --runs=5
npm run report:startup -- --installed --runs=5
openspec validate --all --strict
```

在本地已有的分版本目录中复核时，直接指定产物目录。以下命令只读文件，不会打包、安装或创建标签。

```powershell
node --input-type=module -e "import {verifyRelease} from './scripts/verify-release.mjs'; console.log(await verifyRelease('release/0.7.1', '0.7.1', 'v0.7.1'))"
```

- 普通恢复默认关闭。Windows 保护草稿正文。恢复时还会核对草稿与目录的对应关系。普通会话中的路径、标签顺序、文件系统身份、历史模式与活动目录仍可读。恢复依赖当前 Windows 账户和原来的 GitGlass 用户数据目录。无法保证跨账户恢复，也不能防止同一账户下的程序读取内容。
- 已验证正常退出、原生窗口关闭和页面直接关闭的保存。不要依赖强制退出或突然断电时的恢复。新建配置后立即调用 `app.exit()` 强制结束的单独试验中，下一进程保留了文件，但无法恢复内容。改为正常退出后，同一组草稿完整恢复。旧版只记录路径，首次迁移前应核实目录。回退前先取回草稿并关闭恢复，0.7.0 不能读取新版受保护的会话。
- 安装程序未签名。CI 固定的 Node.js 版本运行检查时，部分开发依赖报告引擎范围或弃用警告，CommonJS 加载 ES 模块也产生实验特性提示。保留现有依赖锁和 CI 版本。
