# 分支与远程同步

[功能索引](../../../docs/README.md#功能索引) · [同步检查](../../../docs/architecture.md#branches-and-remotes) · [同步](../../../tests/integration/remote-sync.integration.test.cjs) · [上游](../../../tests/integration/remote-upstream.integration.test.cjs)

## Purpose

明确拉取和推送会影响的分支。同步涉及本地分支、远程跟踪分支和上游关系。用户在拉取或首次推送时应能预判目标，并在需要手工处理分叉时停止操作。

## Requirements

### Requirement: 检出远程跟踪分支

应用 SHALL 在本地名称可用且工作区干净时，允许从远程跟踪分支创建对应的本地跟踪分支。

#### Scenario: 检出远程分支

- **WHEN** 用户确认检出远程跟踪分支，且同名本地分支不存在、工作区干净
- **THEN** 切换到新建的本地分支，并将对应远程分支设为上游

#### Scenario: 本地已有同名分支

- **WHEN** 用户尝试用已占用的本地分支名检出远程跟踪分支
- **THEN** 阻止检出，保留已有分支

### Requirement: 安全拉取

拉取 SHALL 只允许快进更新。

#### Scenario: 本地与上游分叉

- **WHEN** 上游已更新且本地拥有独立提交
- **THEN** 阻止拉取，不自动创建合并提交或执行变基

### Requirement: 首次推送

设置上游的首次推送 SHALL 显式指定源分支和目标分支。

#### Scenario: 存在同名标签

- **WHEN** 用户确认首次推送本地分支且仓库有同名标签
- **THEN** 仅推送目标分支并建立上游关系，不附带标签

#### Scenario: 推送地址在确认前变化

- **WHEN** 用户预览首次推送后，外部工具修改了该远程的推送地址
- **THEN** 原计划失效，不向旧地址或新地址推送
