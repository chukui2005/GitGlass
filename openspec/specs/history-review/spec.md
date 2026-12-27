# 历史与逐行追溯

[功能索引](../../../docs/README.md#功能索引) · [历史查询](../../../docs/architecture.md#history-and-review) · [筛选](../../../tests/integration/history-query.integration.test.cjs) · [比较](../../../tests/integration/history-review.integration.test.cjs) · [逐行追溯](../../../tests/integration/blame.integration.test.cjs)

## Purpose

按引用、提交或文件定位历史内容。审阅时，用户可以先缩小提交范围，再沿标签或文件行查找来源。分页和本地未提交的编辑都不应改变历史版本的内容。

## Requirements

### Requirement: 组合筛选

历史查询 SHALL 同时应用指定的关键词、作者、分支和文件条件。

#### Scenario: 限定文件和作者

- **WHEN** 用户指定已跟踪文件及作者
- **THEN** 只返回两个条件均满足的提交

### Requirement: 引用定位

应用 SHALL 用完整提交 ID 读取当前列表之外的有效引用目标。

#### Scenario: 标签指向页外提交

- **WHEN** 用户点击不在当前历史页中的标签目标
- **THEN** 展示目标提交详情，明确提示选中项在当前列表之外

### Requirement: 比较提交

应用 SHALL 按用户指定的起点和终点比较两个提交，无法解析任一提交时说明原因。

#### Scenario: 选中的提交已失效

- **WHEN** 用户发起比较时，其中一个提交已不存在
- **THEN** 提示提交不存在并建议重新选择

### Requirement: 文件改名追溯

文件历史 SHALL 沿 Git 识别的重命名追溯先前版本。

#### Scenario: 按新文件名查询

- **WHEN** 用户查看最近一次提交中仅改了名称的文件历史
- **THEN** 结果包含改名提交和改名前该文件的提交记录

### Requirement: 历史文件归属

逐行追溯 SHALL 读取选中提交中的文件。

#### Scenario: 工作区内容已经变化

- **WHEN** 用户在历史版本上查看行归属
- **THEN** 展示该版本的行及对应提交，忽略之后的本地编辑
