# 遴选、撤销与交互式变基

[功能索引](../../../docs/README.md#功能索引) · [提交操作](../../../docs/architecture.md#commit-operations) · [遴选](../../../tests/integration/cherry-pick.integration.test.cjs) · [撤销](../../../tests/integration/revert.integration.test.cjs) · [变基](../../../tests/integration/interactive-rebase.integration.test.cjs)

## Purpose

控制已有提交如何应用、逆转或重排。用户可以从其他分支取回一次修改、创建反向提交或重排线性历史。预览与执行之间的操作范围必须一致，避免意外改写历史。

## Requirements

### Requirement: 单提交操作

遴选和撤销 SHALL 限定为单个普通提交。

#### Scenario: 选择合并提交

- **WHEN** 用户对包含多个父提交的合并提交请求遴选或撤销
- **THEN** 阻止执行，不猜测主线父提交

#### Scenario: 从其他分支遴选

- **WHEN** 用户确认遴选另一分支上的普通提交且应用成功
- **THEN** 当前分支包含该提交的改动，并保留原提交说明

#### Scenario: 撤销一次提交

- **WHEN** 用户确认撤销一个普通提交且逆向改动成功应用
- **THEN** 在当前分支新增一条反向提交，原提交仍保留在历史中

### Requirement: 重排与合并修正

交互式变基 SHALL 按已确认的线性范围和顺序执行。

#### Scenario: 合并修正提交

- **WHEN** 用户把后一条提交标为 fixup 并确认执行
- **THEN** 后一条改动并入前一条提交，保留前一条的提交说明

### Requirement: 预览失效

变基计划 SHALL 仅能使用一次。

#### Scenario: 重复提交请求

- **WHEN** 调用方再次执行已消费的操作 ID
- **THEN** 拒绝第二次变基
