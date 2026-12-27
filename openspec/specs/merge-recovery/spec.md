# 合并与恢复

[功能索引](../../../docs/README.md#功能索引) · [冲突处理](../../../docs/architecture.md#merge-and-conflict-boundary-0611-pr-2) · [合并](../../../tests/integration/merge.integration.test.cjs) · [救援分支](../../../tests/integration/safety-recovery.integration.test.cjs)

## Purpose

保护未提交内容并提供恢复路径。用户在合并前需要确认引用仍然有效，遇到冲突后需要看到实际待解决的文件，也可以通过引用日志另建分支以找回先前的工作。

## Requirements

### Requirement: 合并前检查

合并计划 SHALL 绑定预览时的仓库和引用。

#### Scenario: 目标分支移动

- **WHEN** 用户预览后目标引用发生变化
- **THEN** 旧计划失效，需要重新预览

### Requirement: 冲突处理

应用 SHALL 根据索引列出未解决路径，仅在 Git 处于合并状态时提供继续或中止操作。

#### Scenario: 合并发生冲突

- **WHEN** Git 返回未合并的索引项
- **THEN** 展示冲突路径，保留 Git 的合并状态供继续或中止

#### Scenario: 继续合并

- **WHEN** 用户解决并暂存全部冲突文件，确认继续当前合并
- **THEN** 使用 Git 准备的合并说明完成合并，退出合并状态

#### Scenario: 中止合并

- **WHEN** 用户预览并确认中止 GitGlass 从干净工作区发起的冲突合并
- **THEN** HEAD、索引和工作区恢复到合并前的状态

#### Scenario: 冲突来自应用搁置记录

- **WHEN** 用户应用搁置记录后出现未合并的索引项，且 Git 未处于合并状态
- **THEN** 展示冲突路径，不提供继续合并或中止合并操作

### Requirement: 救援分支

应用 SHALL 支持从引用日志中的有效提交创建救援分支。

#### Scenario: 找回先前提交

- **WHEN** 用户选中引用日志中的提交并确认创建新分支
- **THEN** 新分支指向所选提交，原分支历史保留
