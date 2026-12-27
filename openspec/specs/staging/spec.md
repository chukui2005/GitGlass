# 暂存与提交

[功能索引](../../../docs/README.md#功能索引) · [行与块](../../../docs/architecture.md#line-staging-inside-one-hunk) · [按块](../../../tests/integration/hunk-stage.integration.test.cjs) · [按行](../../../tests/integration/line-stage.integration.test.cjs) · [撤销](../../../tests/integration/line-unstage.integration.test.cjs)

## Purpose

让用户控制下一次提交包含哪些改动。同一文件可能同时包含准备提交的修复和仍在调试的代码。部分暂存和撤销暂存只改变选中范围，其他改动应留在原处。

## Requirements

### Requirement: 部分暂存

对支持的文本差异，应用 SHALL 允许按块或按行更新索引。

#### Scenario: 同一块中仅选一行

- **WHEN** 用户仅暂存两条新增行中的一条
- **THEN** 只有选中行进入索引，工作区文件保持原样

### Requirement: 撤销部分暂存

应用 SHALL 保留未选中的已暂存内容。

#### Scenario: 只撤销一块

- **WHEN** 文件中两个改动块已暂存，用户撤销其中一个
- **THEN** 另一块仍在索引中，工作区保留两处改动

#### Scenario: 只撤销一行

- **WHEN** 同一块内有两条已暂存的新增行，用户只撤销其中一行的暂存
- **THEN** 选中行回到未暂存区，另一行仍已暂存，工作区文件内容不变

### Requirement: 过期差异

写入前 SHALL 校验差异快照。

#### Scenario: 编辑器更新了文件

- **WHEN** 用户预览后文件又被编辑，随后尝试按块暂存
- **THEN** 拒绝使用旧快照写入索引

#### Scenario: 读取已暂存差异后分支前移

- **WHEN** 用户读取已暂存差异后，HEAD 移到文件树相同的新提交，用户随后按行撤销暂存
- **THEN** 拒绝按旧差异更新索引，保留当前暂存内容

### Requirement: 提交范围

提交 SHALL 以索引中的内容为准。

#### Scenario: 文件仅部分暂存

- **WHEN** 用户提交同时含已暂存和未暂存改动的文件
- **THEN** 新提交仅包含已暂存部分，其余改动仍在工作区
