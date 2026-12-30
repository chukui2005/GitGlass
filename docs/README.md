# GitGlass 文档导航

[中文首页](../README.zh-CN.md) · [English](../README.md) · [贡献指南](../CONTRIBUTING.md) · [版本记录](../CHANGELOG.md)

## 从任务开始

| 我想做什么 | 从哪里开始 |
| --- | --- |
| 安装或升级 GitGlass | [下载安装](../README.zh-CN.md#下载与安装) · [安装版和便携版的更新差异](updates.md) |
| 切换多个仓库或重启后继续工作 | [仓库标签](design.md#在仓库之间切换) · [本地会话恢复](design.md#重启后继续工作) · [更新后恢复](updates.md#restoring-a-workspace-after-an-update) |
| 预估合并冲突或检查依赖 | [合并预测、大文件和子模块](design.md#检查仓库) · [诊断规范](../openspec/specs/repository-diagnostics/spec.md) |
| 找到引入回归的提交 | [二分排查](design.md#排查回归) · [隔离工作树保护](../openspec/specs/isolated-bisection/spec.md) |
| 保留当前改动并在另一条分支工作 | [创建和打开工作树](design.md#并行处理同一仓库的两个任务) · [锁定和移除](design.md#锁定和移除工作树) |
| 审阅 AI 或其他工具运行期间的修改 | [记录检查点和分组提交](design.md#审阅一次任务的改动) · [任务检查点规范](../openspec/specs/task-checkpoints/spec.md) |
| 从大量改动中找到一个文件 | [按路径查找和预览新文件](design.md#查找改动文件) · [快捷键](design.md#键盘操作) |
| 只提交文件中的一处修改 | [第一次提交](design.md#第一次提交) · [部分暂存的边界](../openspec/specs/staging/spec.md) |
| 找回历史代码或检查图像变化 | [搜索代码变更](design.md#搜索代码变更) · [对比图片](design.md#对比图片) · [恢复文件或选中的块](design.md#从历史恢复文件) |
| 临时切换任务或处理冲突 | [搁置与恢复](design.md#临时切换任务) · [三栏冲突编辑器](design.md#处理冲突) · [恢复遴选或变基](design.md#恢复遴选或变基) |
| 从分支进入 PR 或追踪工作流 | [连接 GitHub 和查看发布](design.md#github-协作) · [提交与重跑的保护](architecture.md#github-collaboration) |
| 排查 Git 操作失败 | [查看命令账本](design.md#查看命令账本) · [命令执行与诊断](architecture.md#commandrecord-is-the-audit-boundary) |
| 本地启动并修改代码 | [开发环境](../README.zh-CN.md#开发) · [架构](architecture.md) · [工作台交互](design.md) · [工程规范](conventions.md) |
| 复测长历史、窗口交互和恢复 | [0.11.0 开发分支验收](size-and-performance.md#0110-开发分支验收) · [改动文件定位](design.md#查找改动文件) |
| 检查安装包与启动速度 | [性能测量](size-and-performance.md) · [更新验证](updates.md#validation) · [0.7.0 线上升级](archive/qa-0.7.0.md#正式发布与跨版本升级) · [0.7.1 候选包验收](archive/qa-0.7.1.md#windows-候选包) |
| 复测分支比较与冲突恢复 | [中英文操作流程](archive/qa-0.7.2-beta.1.md#工作流复测) · [规范与代码对照](archive/qa-0.7.2-beta.1.md#openspec-对照) · [文件与操作边界](archive/qa-0.7.2-beta.1.md#文件与操作边界) |
| 复测大仓库、失效目录与草稿恢复 | [两版实测](size-and-performance.md#多仓库与大改动列表) · [场景与代码对照](archive/qa-0.7.1.md#openspec-对照) · [退出保存](archive/qa-0.7.1.md#退出保存回归) |
| 维护仓库或发布版本 | [CI 与权限](ci-cd.md) · [发布流程](releasing.md) |

## 功能索引

第一列列出已实现的行为和验收场景。排查问题时，可以沿同一行查看设计依据、主进程实现和对应测试。

| OpenSpec 规范 | 架构说明 | 主进程入口 | 代表性测试 |
| --- | --- | --- | --- |
| [GitHub 协作](../openspec/specs/github-collaboration/spec.md) | [会话与请求](architecture.md#github-collaboration) | [github-service](../electron/github-service.cjs) | [审查与工作流](../tests/integration/github-collaboration.integration.test.cjs) |
| [打开与克隆](../openspec/specs/repository-access/spec.md) | [打开与克隆](architecture.md#opening-and-refreshing-repositories) | [repository-opener](../electron/repository-opener.cjs) · [repository-cloner](../electron/repository-cloner.cjs) | [本地打开](../tests/integration/recent-repositories.integration.test.cjs) · [克隆](../tests/integration/clone-repository.integration.test.cjs) |
| [仓库标签与会话](../openspec/specs/workspace-sessions/spec.md) | [启动与会话](architecture.md#startup-and-workspace-state) | [repository-context](../electron/repository-context.cjs) · [workspace-session](../electron/workspace-session.cjs) | [仓库隔离](../tests/integration/repository-context.integration.test.cjs) · [窗口重启](../tests/ui/workspace-main.test.cjs) |
| [仓库诊断](../openspec/specs/repository-diagnostics/spec.md) | [只读范围](architecture.md#repository-diagnostics) | [合并预测](../electron/merge-prediction.cjs) · [本地文件](../electron/repository-assets.cjs) | [集成测试](../tests/integration/diagnostics.integration.test.cjs) |
| [二分排查](../openspec/specs/isolated-bisection/spec.md) | [候选与隔离](architecture.md#isolated-bisection) | [二分服务](../electron/isolated-bisection.cjs) | [集成测试](../tests/integration/bisection.integration.test.cjs) |
| [并行工作树](../openspec/specs/linked-worktrees/spec.md) | [清单与操作](architecture.md#linked-worktrees) | [worktree-service](../electron/worktree-service.cjs) · [worktree-removal](../electron/worktree-removal.cjs) | [创建](../tests/integration/worktree-create.integration.test.cjs) · [移除](../tests/integration/worktree-manage.integration.test.cjs) · [窗口联调](../tests/ui/worktree-window.test.cjs) |
| [工作台导航](../openspec/specs/workbench-navigation/spec.md) | [定位与预览](architecture.md#changed-file-navigation-and-previews) | [未跟踪文件预览](../electron/untracked-preview.cjs) · [查找模型](../src/command-palette-model.js) | [真实窗口](../tests/ui/workbench-navigation-window.test.cjs) · [文件边界](../tests/integration/untracked-preview.integration.test.cjs) |
| [命令账本](../openspec/specs/command-ledger/spec.md) | [命令记录](architecture.md#commandrecord-is-the-audit-boundary) | [git-command-service](../electron/git-command-service.cjs) | [输出和超时](../tests/unit/git-command-service.test.cjs) · [操作指引](../tests/ui/recovery-ledger.test.mjs) |
| [任务检查点](../openspec/specs/task-checkpoints/spec.md) | [区间差异与提交接续](architecture.md#task-checkpoints) | [checkpoint-service](../electron/checkpoint-service.cjs) | [真实 Git 回归](../tests/integration/checkpoints.integration.test.cjs) |
| [暂存与提交](../openspec/specs/staging/spec.md) | [行与块](architecture.md#line-staging-inside-one-hunk) | [repository-service](../electron/repository-service.cjs) · [patch-hunks](../electron/patch-hunks.cjs) | [按块](../tests/integration/hunk-stage.integration.test.cjs) · [按行](../tests/integration/line-stage.integration.test.cjs) · [撤销](../tests/integration/line-unstage.integration.test.cjs) |
| [历史与逐行追溯](../openspec/specs/history-review/spec.md) | [历史查询](architecture.md#history-and-review) · [分支比较](design.md#比较分支) | [repository-service](../electron/repository-service.cjs) · [git-blame](../electron/git-blame.cjs) | [筛选](../tests/integration/history-query.integration.test.cjs) · [比较提交](../tests/integration/history-review.integration.test.cjs) · [比较分支](../tests/integration/branch-comparison.integration.test.cjs) · [逐行追溯](../tests/integration/blame.integration.test.cjs) |
| [分支与远程同步](../openspec/specs/remote-sync/spec.md) | [同步检查](architecture.md#branches-and-remotes) | [repository-service](../electron/repository-service.cjs) | [同步](../tests/integration/remote-sync.integration.test.cjs) · [上游](../tests/integration/remote-upstream.integration.test.cjs) |
| [搁置与恢复改动](../openspec/specs/stash/spec.md) | [恢复索引](architecture.md#stash-boundary-0611-pr-1) | [stash-service](../electron/stash-service.cjs) | [保存与应用](../tests/integration/stash.integration.test.cjs) |
| [合并与恢复](../openspec/specs/merge-recovery/spec.md) | [冲突处理](architecture.md#merge-and-conflict-boundary-0611-pr-2) | [merge-service](../electron/merge-service.cjs) · [conflict-service](../electron/conflict-service.cjs) | [合并](../tests/integration/merge.integration.test.cjs) · [冲突编辑](../tests/integration/conflict-editor.integration.test.cjs) · [救援分支](../tests/integration/safety-recovery.integration.test.cjs) |
| [遴选、撤销与交互式变基](../openspec/specs/history-operations/spec.md) | [提交操作](architecture.md#commit-operations) · [恢复](architecture.md#operation-recovery) | [cherry-pick-service](../electron/cherry-pick-service.cjs) · [revert-service](../electron/revert-service.cjs) · [interactive-rebase-service](../electron/interactive-rebase-service.cjs) | [遴选](../tests/integration/cherry-pick.integration.test.cjs) · [撤销](../tests/integration/revert.integration.test.cjs) · [变基](../tests/integration/interactive-rebase.integration.test.cjs) · [恢复](../tests/integration/operation-recovery.integration.test.cjs) |
| [应用设置](../openspec/specs/preferences/spec.md) | [桌面偏好](architecture.md#desktop-preferences) | [preferences-store](../electron/preferences-store.cjs) · [editor-service](../electron/editor-service.cjs) | [配置](../tests/unit/preferences-store.test.cjs) · [编辑器](../tests/integration/editor.integration.test.cjs) |
| [应用更新](../openspec/specs/application-updates/spec.md) | [更新服务](updates.md#main-process-boundaries) | [update-service](../electron/update-service.cjs) · [update-recovery](../electron/update-recovery.cjs) | [更新与安装](../tests/unit/update-service.test.cjs) · [重启草稿](../tests/unit/update-recovery.test.cjs) |

## OpenSpec

**查计划**　[版本路线](../openspec/roadmap.md)记录当前里程碑、验收任务和后续候选方向。

**查现状**　先读 `openspec/specs/<功能>/spec.md`。每条 `Requirement` 说明行为约束，`Scenario` 用 `WHEN` 和 `THEN` 描述触发条件与可观察结果。

**改行为**　在 `openspec/changes/<变更名>/` 记录提案、规范差异、设计和任务。实现并验证后，将已交付的变化同步到现行规范，再归档变更。正文使用[项目配置](../openspec/config.yaml)指定的中文，保留英文结构标题和关键字。

**核对示例**　同一文件里只撤销一行暂存时，从[暂存规范](../openspec/specs/staging/spec.md#requirement-撤销部分暂存)确认预期，再看[索引写入流程](architecture.md#line-staging-inside-one-hunk)。[按行撤销测试](../tests/integration/line-unstage.integration.test.cjs)会同时检查选中行、其他暂存内容和工作区文件。

在含有 `package.json` 和 `openspec/config.yaml` 的仓库根目录运行以下命令。启动 GitGlass 无需安装 OpenSpec CLI。

```powershell
openspec list --specs          # 查看现行规范
openspec list                  # 查看进行中的变更
openspec validate --all --strict
```

## 历史资料

[历史索引](archive/README.md)收录各阶段设计、评审和验收记录。排查某个版本的差异时，先从[版本记录](../CHANGELOG.md)确认交付时间。
