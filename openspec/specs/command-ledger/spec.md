# 命令账本

[功能索引](../../../docs/README.md#功能索引) · [命令记录](../../../docs/architecture.md#commandrecord-is-the-audit-boundary) · [输出和超时](../../../tests/unit/git-command-service.test.cjs)

## Purpose

让用户追溯每次 Git 操作的来源和结果。用户需要区分界面提出的计划、后台读取和已经发生的写入，并能在操作失败时核对 Git 返回的信息及输出是否完整。

## Requirements

### Requirement: 预览与执行

应用 SHALL 将待确认计划与实际执行记录分开。

#### Scenario: 取消操作

- **WHEN** 用户取消已预览的写入计划
- **THEN** 账本不出现该写入命令的执行记录，已发生的只读检查仍可追溯

### Requirement: 执行结果

账本 SHALL 区分用户操作与后台读取，并保留工作目录、命令参数和执行结果。

#### Scenario: Git 返回失败

- **WHEN** 命令返回非零退出码
- **THEN** 记录失败状态和退出码，在允许保留输出时提供经过脱敏的错误信息

#### Scenario: 命令执行超时

- **WHEN** Git 进程超过本次操作的执行时限
- **THEN** 命令服务终止该进程，在记录中标明超时

### Requirement: 输出限制

命令服务 SHALL 标记被截断的输出。

#### Scenario: 超过字节上限

- **WHEN** Git 输出超过本次请求允许的大小
- **THEN** 结果标明截断，调用方能区分部分输出和完整输出

#### Scenario: 只保留执行信息

- **WHEN** 请求关闭输出留存且实际输出超过上限
- **THEN** 账本保留命令结果和截断标记，不保存标准输出或错误输出的正文
