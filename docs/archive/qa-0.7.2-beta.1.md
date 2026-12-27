# 0.7.2-beta.1 分支比较与冲突恢复验收

[历史资料](README.md) · [工作台指南](../design.md#比较分支) · [架构](../architecture.md#operation-recovery) · [发布流程](../releasing.md)

本轮从 [PR #116](https://github.com/chukui2005/GitGlass/pull/116) 合入后的 `b6cfcb6` 开始。解决旧分支与 0.7.1 的冲突时保留了仓库会话、更新恢复和历史筛选。第三阶段把分支审阅、冲突编辑和恢复放在同一工作台里，写文件、暂存和继续 Git 操作各自需要用户确认。

## 工作流复测

[Windows 窗口测试](../../tests/ui/review-window.test.cjs)通过[实际操作步骤](../../tests/support/review-flow.cjs)打开临时仓库。`src/theme[1].ts` 包含两处冲突，旁边放置同样能匹配通配符的 `src/theme1.ts`。两次复测均检查相邻文件、HEAD、索引和工作区。

| 环境 | 操作与观察 |
| --- | --- |
| 中文浅色 | 在 1440 × 900 窗口比较两个分支并交换方向。窗口调到 1024 × 680 后，关闭并重开编辑器，逐块选择和手改，预览、写入、单独暂存，继续遴选。新提交保留 Git 准备的说明和手写内容。 |
| 英文深色 | 在 1024 × 680 窗口核对变基的两侧含义、手改和整份结果。暂存后预览跳过并取消，再确认中止。HEAD 回到原提交，工作区和索引干净。 |
| 两种语言 | 检查弹窗可见范围、焦点返回和账本定位。写入后可从账本回到当前冲突，操作结束后旧记录只提供刷新。两组共检查 18 个窗口状态。 |

[交互式变基窗口测试](../../tests/ui/interactive-rebase-window.test.cjs)还会重排两个真实提交，制造冲突后关闭并重开窗口。重新打开时，变基提交和步骤保持一致，继续按钮不可用。预览跳过和中止后分别取消，未合并项仍在。处理并暂存文件后预览继续，取消后 Git 仍停在原提交。最后从终端中止，核对原 HEAD、文件内容和窗口刷新。

## OpenSpec 对照

`add-visual-conflict-recovery` 涉及四份规范。表内场景数按变更里的场景标题计算。实现行号以本次候选代码为准。

| 需求 | 场景 | 实现入口 | 可复测的行为 |
| --- | ---: | --- | --- |
| [分支间比较](../../openspec/changes/add-visual-conflict-recovery/specs/history-review/spec.md#requirement-分支间比较) | 5 | [branch-comparison.cjs:28](../../electron/branch-comparison.cjs#L28) | [真实分支](../../tests/integration/branch-comparison.integration.test.cjs)验证分叉、同一提交、改名、二进制、截断和缺少本地对象。[比较窗口](../../tests/ui/branch-comparison.test.mjs)验证交换、删除、重新选择和迟到结果。 |
| [冲突处理](../../openspec/changes/add-visual-conflict-recovery/specs/merge-recovery/spec.md#requirement-冲突处理) | 5 | [merge-service.cjs:310](../../electron/merge-service.cjs#L310) | [合并、继续和中止](../../tests/integration/merge.integration.test.cjs)只用于合并。[来源识别](../../tests/integration/recovery-state.integration.test.cjs)区分 Stash、遴选和变基。 |
| [逐块编辑文本冲突](../../openspec/changes/add-visual-conflict-recovery/specs/merge-recovery/spec.md#requirement-逐块编辑文本冲突) | 4 | [conflict-text.mjs:27](../../electron/conflict-text.mjs#L27)和 [conflict-editor.jsx:25](../../src/conflict-editor.jsx#L25) | [解析与重建](../../tests/unit/conflict-text.test.mjs)覆盖空侧、共同祖先、换行和残留标记。[编辑器测试](../../tests/ui/conflict-editor.test.mjs)覆盖手改、变基标签、预览和外部处理。 |
| [冲突结果写入](../../openspec/changes/add-visual-conflict-recovery/specs/merge-recovery/spec.md#requirement-冲突结果写入) | 3 | [conflict-service.cjs:150](../../electron/conflict-service.cjs#L150)和 [conflict-file.cjs:92](../../electron/conflict-file.cjs#L92) | [写入测试](../../tests/integration/conflict-editor.integration.test.cjs)核对中文、CRLF、文件末尾、外部改动、文件和锁被替换、取消、重复确认及关联工作树隔离。 |
| [识别待恢复的操作](../../openspec/changes/add-visual-conflict-recovery/specs/history-operations/spec.md#requirement-识别待恢复的操作) | 2 | [recovery-state.cjs:36](../../electron/recovery-state.cjs#L36) | [状态测试](../../tests/integration/recovery-state.integration.test.cjs)验证最后一个文件暂存后重开、空提交、混合标记、撤销和邮件补丁。 |
| [确认恢复操作](../../openspec/changes/add-visual-conflict-recovery/specs/history-operations/spec.md#requirement-确认恢复操作) | 5 | [operation-recovery.cjs:87](../../electron/operation-recovery.cjs#L87)和 [recovery-files.cjs:78](../../electron/recovery-files.cjs#L78) | [执行测试](../../tests/integration/operation-recovery.integration.test.cjs)覆盖继续、跳过、中止、下一次冲突和预览失效。[确认窗口](../../tests/ui/operation-recovery.test.mjs)检查受影响范围和不可用原因。 |
| [冲突与恢复的操作记录](../../openspec/changes/add-visual-conflict-recovery/specs/command-ledger/spec.md#requirement-冲突与恢复的操作记录) | 2 | [workbench-ui.jsx:670](../../src/workbench-ui.jsx#L670) | [账本测试](../../tests/ui/recovery-ledger.test.mjs)区分文件写入、校验拒绝和 Git 执行。检查操作标识、退出状态、取消和共享摘要。打开命令面板时禁用恢复按钮，按 `Esc` 后重新启用。[渲染测试](../../tests/ui/ledger-rendering.test.mjs)检查此时不会重绘全部 120 条记录。 |
| [操作恢复指引](../../openspec/changes/add-visual-conflict-recovery/specs/command-ledger/spec.md#requirement-操作恢复指引) | 2 | [workbench-ledger.js:202](../../src/workbench-ledger.js#L202)和 [main.jsx:1417](../../src/main.jsx#L1417) | [窗口测试](../../tests/support/review-flow.cjs)区分未结束的操作和历史记录。查看指引不会重放命令。 |

### 核验结论

| 项目 | 结果 |
| --- | --- |
| 完整性 | [16 项任务](../../openspec/changes/add-visual-conflict-recovery/tasks.md)全部完成。四份规范新增七条需求，修订一条，保留了合并和搁置冲突的原有场景。 |
| 正确性 | 对照上表复核了八条需求和 28 个场景。测试检查了实际提交、索引、磁盘文件和账本记录，覆盖成功、取消、拒绝和再次冲突。 |
| 一致性 | 五项[设计决策](../../openspec/changes/add-visual-conflict-recovery/design.md)均有对应实现。主进程持有写入计划，界面只提交已预览的操作标识。比较固定两端提交，恢复入口重新读取 Git 状态，账本只提供定位和刷新。未新增运行时依赖。 |

规范检查全部通过，没有未核验的场景、阻塞问题或待处理的警告。适用范围见[文件与操作边界](#文件与操作边界)。

## 文件与操作边界

- 在 Git 2.56.0 的 SHA-256 测试仓库中，比较含中文和表情符号的远程跟踪引用。用 `zdiff3` 处理两处冲突，写入手改内容并单独暂存，重新打开后分别继续遴选和变基。提交内容与预览相符，工作区干净，账本没有手改正文。
- 在名称含中文、空格和方括号的关联工作树处理 `zdiff3` 冲突，重开后继续遴选。主工作树不能使用另一工作树的确认标识，主分支和文件保持原样。
- 路径查询和已打开句柄在 Windows 的 Node.js 22.12.0 下可能返回不同的卷信息。文件快照由句柄提供卷号、文件编号和创建时间，并核对路径、字节、链接数和修改时间。另一进程替换了索引锁时，拒绝写入且保留新锁。故意截断未合并项的输出，同时让属性读取保持等待，验证并行读取全部结束后才释放锁，文件不变。
- 在最后一次读取和 Git 执行之间占用索引锁。遴选和变基的跳过及中止均返回失败，仍停留在原提交。多提交序列中已前进到另一处冲突时才提示新的暂停点。
- 在缺少文件内容的部分克隆中，远程仓库可用时仍能离线比较提交。缺失对象的文件无法预览，复测前后对象包清单相同。
- 内置编辑器面向有两侧普通文件的 UTF-8 文本，单个输入上限为 512 KiB。复杂驱动、非文本和无法完整验证的重放序列需外部处理。写入前和恢复前会重新核对状态，其他程序仍可并发更改仓库。出现无法确认的提示时，请先保留自己的编辑，检查 `git status` 和命令账本。

## Windows 候选包

2026-12-27 在 Windows 11 x64 上，使用 Git 2.45.1、Node.js 22.12.0、npm 10.9.0 和 Electron 45.2.3，在隔离目录安装锁定依赖。用发布脚本生成显式版本 `0.7.2-beta.1`，不创建标签。以下数字对应本地候选包。GitHub 会在标签推送后重新构建，下载时请用[同一发布页](https://github.com/chukui2005/GitGlass/releases/tag/v0.7.2-beta.1)的 `SHA256SUMS.txt` 校验。

| 检查 | 实测结果 |
| --- | --- |
| 安装包与便携包 | NSIS 安装包 107,282,827 字节，ZIP 142,308,492 字节。五份文件齐全，版本、SHA-256 和更新清单中的 SHA-512 通过[发布校验](../../scripts/verify-release.mjs)。 |
| 差分下载 | 用 `app-builder` 对安装包重新生成 `blockmap`，比较解压后的全部 5,103 个块，偏移、长度和校验值一致。 |
| 包内应用 | 从 EXE 和 ZIP 分别提取 `resources/app.asar`。两份的 SHA-256 都是 `3de8d2a5a8988ad3272ec76a9cfb5c2a4c5a32713c5841f3c6e033883cb93170`。逐一比对主进程、资源和构建输出，78 份文件内容一致，包含三个新增窗口的脚本和样式。 |
| 窗口与启动 | [实际 EXE 测试](../../tests/ui/electron-shell.test.cjs)验证了版本、标题栏和菜单。解压 ZIP 后比对程序文件，并另行启动至 `ready-to-show`。用临时用户目录各启动五次，从进程创建到 `ready-to-show` 的中位数分别为 618 ms（便携）和 616 ms（临时启用安装标记）。测量后已移除标记。 |
| 更新通道 | 用实际生成的 `latest.yml` 调用[版本判断](../../electron/update-service.cjs)。0.7.1 稳定版忽略这次更新，较早的 Beta 能匹配安装包，同版本和更高版本不会重复安装或降级。 |

安装包未签名。本轮使用打包后的应用验证启动和更新判断，没有在本机执行安装或在线升级。

## 回归结果

在上述 Windows 候选包目录运行 ESLint、TypeScript 和全部覆盖率测试。Vite 生产构建和静态检查通过，154 个测试文件中的 1,614 项测试全部通过，包含真实 Git、Electron 窗口和打包后的 EXE。另在 Git 2.56.0 上禁用重试复跑五组集成测试，66 项全部通过。

| 行 | 语句 | 函数 | 分支 |
| ---: | ---: | ---: | ---: |
| 88.19% | 85.42% | 87.52% | 75.88% |

覆盖率按 [Vite 配置](../../vite.config.mjs)统计。`electron/main.cjs` 和 `electron/preload.cjs` 在独立进程中运行，由真实窗口测试检查。

## 如何复测

在独立的 Windows 检出目录中使用发布标签复测，避免覆盖本地已有的 `release/` 文件。先构建安装包，再运行覆盖率测试，可让外壳测试直接检查真实 EXE。

```powershell
npm ci
npm run lint
npm run typecheck
npm run dist:win
$env:TAG_NAME = 'v0.7.2-beta.1'
npm run verify:release
npm run test:coverage
npm run report:size
npm run report:startup -- --runs=5
npm run report:startup -- --installed --runs=5
openspec validate --all --strict
```
