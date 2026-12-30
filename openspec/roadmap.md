# GitGlass 版本路线

本轮从 v0.7.3 测试版推进到 v0.11.0。版本号用于划分开发范围，完成检查后通过 PR 合入主分支。本轮不创建版本标签或发布包。开发中的提案放在 [changes](changes/)，已交付行为以 [specs](specs/) 为准。

| 版本 | 方向与范围 | 可验收的用户任务 | 状态 |
| --- | --- | --- | --- |
| v0.7.3 | 图片对比、历史代码搜索、单文件历史恢复 | 通过代码片段找到一次修改，核对图片差异，取回一个文件或部分文本且保留暂存区 | [实现已归档](changes/archive/2026-12-28-add-history-search-images-and-restore/tasks.md) · [v0.7.3-beta.1](https://github.com/chukui2005/GitGlass/releases/tag/v0.7.3-beta.1) |
| v0.7.4 | 历史与工作树反馈 | 分清没有匹配和读取不完整，工作树写入成功后若刷新失败可以补读 | [实现已归档](changes/archive/2026-12-29-clarify-incomplete-repository-reads/tasks.md) |
| v0.8.0 | GitHub 授权与仓库关联、PR、CI、Release 和后台通知 | 从当前分支发起审查，确认合并条件，追踪检查，定位失败并按权限重跑，查看发布结果 | [实现已归档](changes/archive/2026-12-29-add-github-collaboration/tasks.md) |
| v0.9.0 | 本地检查点、AI 修改审阅、智能分组提交 | 开始任务前保存检查点，对比期间新增的修改，保留原有工作，分组复核并提交 | [实现已归档](changes/archive/2026-12-30-add-task-checkpoints/tasks.md) |
| v0.10.0 | 图形化二分排查、Git LFS、子模块、合并冲突预测 | 在隔离工作树定位引入回归的提交，检查大文件、子模块指针和合并风险 | [实现已归档](changes/archive/2026-12-30-add-repository-diagnostics/tasks.md) |
| v0.11.0 | 工作台交互、性能、稳定性与跨平台支持评估 | 复测典型工作流、升级与恢复，公布性能对照、支持平台和已知限制，完成工作台视觉验收 | [实现已归档](changes/archive/2026-12-30-improve-workbench-usability/tasks.md) |

## 推进方式

1. 每次开始一个里程碑前，核对现行规范。按可独立验收的能力建立 OpenSpec 变更，记录范围、边界、场景与任务。
2. 对照场景验收后同步规范并归档。更新本表的状态和归档链接，区分测试版与正式版。发布遵守[发布流程](../docs/releasing.md)。
3. 远程协作需要用户授权，纯本地功能仍可离线使用。检查点只表达两个时间点之间的变化，不能由此推断作者。跨平台支持须经过实机验证后再承诺。
