# GitGlass 0.7.0 多仓库与并行工作树验收

[历史资料](README.md) · [使用说明](../design.md#并行处理同一仓库的两个任务) · [架构](../architecture.md#startup-and-workspace-state) · [发布流程](../releasing.md)

2026-12-27 在 Windows 11 x64 上，使用 Git 2.45.1、Node.js 22.12.0 和 Electron 45.2.3 验证本地候选版本。所有写入测试都使用临时 Git 仓库，应用重启使用独立用户目录。

## 从原任务切到紧急修复

1. 在主目录保留已暂存和未暂存的内容、未跟踪文件及中文草稿。新建 `hotfix/repair`，先查看起点、目标目录和命令。此时磁盘上还没有目标目录。
2. 确认创建后，检查新目录中的文件来自所选提交。切到新标签，只在新工作树中暂存并提交，写入第二份草稿。
3. 开启恢复后重启。在英文深色界面确认活动目录和第二份草稿，按 **Ctrl+Tab** 返回原任务。再从已占用分支进入工作树管理器，完成锁定和解锁。
4. 先确认打开的工作树不能移除。关闭标签后，核对待清除的草稿，输入完整分支名并确认移除。检查修复分支和新提交仍在，已删除目录不再出现在最近仓库和重新打开入口中。对比原目录的 HEAD、工作区和暂存区，内容保持一致。

[真实窗口回归](../../tests/ui/worktree-window.test.cjs)使用[生产窗口和预加载接口](../../tests/support/worktree-flow.cjs)走完上述步骤。覆盖中文浅色与英文深色界面，在 1024 × 680、1280 × 820、1440 × 900 窗口检查焦点、滚动和横向溢出。

## 会话、隔离与恢复

| 场景 | 验收结果 | 回归入口 |
| --- | --- | --- |
| 同名仓库与键盘切换 | 从 64 个同名 `api` 目录恢复，标签标题可以区分。首尾循环、搜索后跳转及切换后的草稿顺序正确。分支名和改动数出现后，活动标签和关闭按钮仍在可视区内。 | [重启与布局](../../tests/ui/workspace-main.test.cjs) |
| 离线与损坏的配置 | 仅首尾两个目录在线时仍可循环。损坏的会话文件保留到用户确认清除。关闭恢复后本地副本消失，窗口内文字仍在。 | [本地会话](../../tests/unit/workspace-session.test.cjs) |
| 恢复更新前的草稿 | 目标离线时，启动回退仓库不会使用或清除这份草稿。目标恢复后再次启动，只向原目录交回草稿。 | [更新恢复](../../tests/ui/workspace-main.test.cjs) |
| 切换时仍有请求在途 | A 的慢读取无法替换 B 的界面。A → B → A 后，最初的写入请求和安装请求仍然失效。打开失败时保留原仓库。 | [主进程](../../tests/integration/repository-context.integration.test.cjs) · [渲染层](../../tests/ui/workspace-sessions.test.mjs) |
| 工作树和命令归属 | 在 A 中发起对 B 的核查，命令记在 A，工作目录保留 B。所有标签合计最多保留 300 条记录。监听器跟随活动目录，并监视共享引用。 | [账本](../../tests/unit/workspace-ledger.test.cjs) · [监听器](../../tests/unit/repository-watcher.test.mjs) |

另从便携包提取 `app.asar`，在隔离的 Electron 进程中加载应用入口。使用 64 个真实 Git 仓库，每个路径都包含空格、中文和方括号。依次切到最末、首个、最末和搜索命中的中间标签，核对全部 64 份多行草稿、标签顺序、选中路径及监听状态。

## 0.6.14 数据兼容

从 0.6.14 便携包加载先前版本，在隔离用户目录中通过实际预加载接口写入最近仓库、深色主题、青色强调色、英文界面和 Diff 阅读设置。再使用旧版的 `UpdateStore` 模拟一份更新重启草稿。草稿所属目录 A 与最近仓库首项 B 使用相同的文件夹名。

首次载入 0.7.0 时，应用恢复 A 的多行草稿，显示已暂存、未暂存和未跟踪三行状态，保留旧设置并消费更新恢复记录。再次启动时回到 B，提交框为空。两个阶段都没有生成 `workspace-session.json`，原文件和未跟踪内容保持一致。

## 工作树保护和大仓库

- [清单与打开](../../tests/integration/worktree-inventory.integration.test.cjs)覆盖分离头、锁定、失效登记、特殊路径、伪造指针、同名分支与标签。[异常清单](../../tests/unit/worktree-inventory.test.cjs)验证输出被截断后不会把已读出的部分当作完整结果。
- [创建与检出](../../tests/integration/worktree-create.integration.test.cjs)覆盖空闲分支、明确起点、Windows 路径大小写、目标碰撞、起点移动、过期计划和失败的检出钩子。检查命令账本，失败后不重试写入，也不清理可能已经产生的文件。
- [保护与移除](../../tests/integration/worktree-manage.integration.test.cjs)覆盖锁文件、操作中状态、忽略文件、空目录、特殊索引标记、隐藏修改和内容过滤器。[确认界面](../../tests/ui/worktree-dialog.test.mjs)验证分支名必须完全一致，失败的计划不能重复执行。

在独立临时仓库中生成 10,000 个带中文文件名的跟踪文件及一份 `.gitignore`。其中 3,000 个文件有未暂存修改，一个文件同时有暂存内容，另有一个未跟踪文件。工作台完整读取 3,002 行状态。创建附加工作树后共有 252 个本地分支。

| 操作 | 本机观测 |
| --- | ---: |
| 打开原目录并读取状态 | 259 ms |
| 预览创建 | 400 ms |
| 创建分支和工作树并复核 | 5,513 ms |
| 读取工作树清单，三次取中位数 | 246 ms |
| 首次移除预览 | 3,606 ms |
| 确认时检测到新增的忽略文件并拒绝执行 | 407 ms |
| 清理测试文件后重新预览 | 3,407 ms |
| 执行前复查、移除和结果核实 | 7,218 ms |

拒绝移除后读取新增文件，确认其内容仍在。清除该测试文件，重新预览并确认后，检查附加目录已消失、分支仍指向原提交。原目录分支、HEAD、索引条目、文件状态、未暂存差异和未跟踪文件均与测试前一致。表中数据来自主进程服务，测量时还有其他测试运行，仅供本机复测参考。

## OpenSpec 核验

[提案](../../openspec/changes/archive/2026-12-27-add-parallel-workspaces/proposal.md) · [设计](../../openspec/changes/archive/2026-12-27-add-parallel-workspaces/design.md) · [任务清单](../../openspec/changes/archive/2026-12-27-add-parallel-workspaces/tasks.md)

| 检查项 | 结果 |
| --- | --- |
| 完整性 | 14 项任务全部完成，提案、设计、任务和 3 份增量规范均已归档。 |
| 正确性 | 新增 10 条需求、22 个场景，均有实现和回归依据。没有移除或重命名的需求。 |
| 一致性 | 每次激活都绑定固定根目录。切换与写入互斥，旧请求不能写入新目录。普通草稿按用户选择保存。工作树写入沿用现有预览、确认和命令账本机制。 |

[仓库会话](../../openspec/specs/workspace-sessions/spec.md)的 4 条需求由[仓库上下文](../../electron/repository-context.cjs)、[会话读写](../../electron/workspace-session.cjs)和[标签栏](../../src/workspace-tabs.jsx)实现。[并行工作树](../../openspec/specs/linked-worktrees/spec.md)的 5 条需求对应[清单读取](../../electron/worktree-inventory.cjs)、[创建](../../electron/worktree-creation.cjs)、[保护与执行](../../electron/worktree-service.cjs)及[移除核查](../../electron/worktree-removal.cjs)。[命令账本](../../openspec/specs/command-ledger/spec.md#requirement-工作树内查看记录)新增的 1 条需求由[命令服务](../../electron/git-command-service.cjs)按发起工作树过滤。

归档前逐条核对增量规范和现行要求，未发现遗漏、重复或阻断归档的问题。归档后，12 份现行规范全部通过严格校验。

## 整体回归

主仓库运行 `npm run test:coverage`，139 个测试文件、1,473 项测试全部通过。下表取自本轮 V8 覆盖率汇总。项目对四项指标分别设置 50% 的下限。Electron 主进程入口和预加载脚本在独立进程中运行，由上面的真实窗口测试验证。

| 指标 | 覆盖率 | 已覆盖 / 总数 |
| --- | ---: | ---: |
| 语句 | 84.13% | 9,208 / 10,944 |
| 分支 | 74.26% | 8,044 / 10,832 |
| 函数 | 86.17% | 1,640 / 1,903 |
| 行 | 87.04% | 7,886 / 9,060 |

`npm run lint`、`npm run typecheck`、`npm run build` 和 `openspec validate --all --strict` 均通过。Vite 仍提示主 JavaScript 文件超过 500 kB。本次生产构建的主文件为 712.09 kB，gzip 后 194.50 kB。工作树管理器按需加载，单独的 JavaScript 文件为 17.32 kB，gzip 后 5.71 kB。

## Windows 候选包

在独立目录按锁文件安装依赖，以 0.7.0 版本号运行 `npm run dist:win`。使用预期版本 `v0.7.0` 运行[产物校验](../../scripts/verify-release.mjs)。五个文件齐全，安装程序和 ZIP 的 SHA-256 与清单相符，`latest.yml` 记录的安装程序名称、版本、大小和 SHA-512 正确。解压分块映射后，分块长度之和与安装程序字节数一致。

提取 ZIP 和 NSIS 内嵌应用，分别对照 `win-unpacked` 核对相对路径和 SHA-256。ZIP 有 20 个文件，NSIS 有 21 个，多出安装提权助手 `resources/elevate.exe`。两份 `app.asar` 一致，含 0.7.0 元数据、工作树服务及按需加载的管理界面。打包版只带中英文语言包。[外壳测试](../../tests/ui/electron-shell.test.cjs)验证 GitGlass.exe、版本、原生菜单和标题栏。

用[启动脚本](../../scripts/report-startup.mjs)各启动三次，便携包和临时添加安装标记的解包应用从启动到窗口就绪的中位数分别为 643 ms 和 634 ms。数据来自本地预验收构建。安装程序和主程序均未签名。

**本地验证边界**　本地预验收没有在用户系统安装程序或执行线上升级。外部程序仍可能在最终检查和 Git 操作之间写入文件，移除前应停止编辑目标目录。

## 正式发布与跨版本升级

2026-12-27，[PR #118](https://github.com/chukui2005/GitGlass/pull/118) 通过 [PR 检查](https://github.com/chukui2005/GitGlass/actions/runs/52082645147)后合并。[主分支检查](https://github.com/chukui2005/GitGlass/actions/runs/52084784808)通过 1,473 项测试，行覆盖率 87.30%。版本标签 `v0.7.0` 对应提交 `25988074483ea691fd23c5471dd4dcdb0be55d21`。[发布工作流](https://github.com/chukui2005/GitGlass/actions/runs/52084818286)生成[正式版五个文件](https://github.com/chukui2005/GitGlass/releases/tag/v0.7.0)。

在独立 Windows Server 2022 虚拟机中，用正式版 0.6.14 的 NSIS 安装程序安装到路径含空格的自定义目录。先用[隔离更新源](https://github.com/chukui2005/GitGlass/actions/runs/52083912117)预验收，再使用[线上正式更新源](https://github.com/chukui2005/GitGlass/actions/runs/52085169380)复测。两次都验证了以下行为。

- ZIP 版不原地更新。安装版后台下载时不弹窗，校验通过后显示更新提示。
- Git 操作未结束或提交草稿不符合保存条件时不启动安装器。正常退出不安装，下次启动能恢复缓存。
- 点击重启更新后，0.7.0 从相同目录自动启动。仓库和草稿恢复，HEAD、索引和工作区文件逐字节一致。

重新下载正式版文件后，逐个对照 GitHub 公布的长度和 SHA-256，再核对 `SHA256SUMS.txt`、`latest.yml` 的 SHA-512 和分块总长度。安装程序为 107,245,664 字节，SHA-256 为 `4d8b0a7d47b57ffc28a034344d80578cf7b1322762ee1f41ea23add7b76b6440`。正式包未签名。

**后续发现**　0.7.0 的路径操作可能把文件名当作 Git 路径模式。例如，选择 `note[1].js` 时也可能暂存 `note1.js`。在 0.7.0 中请避开这类文件的暂存、取消暂存和丢弃操作。0.7.1 候选版按字面路径处理这些名称。
