## MODIFIED Requirements

### Requirement: 写入前复核

用户确认保存或应用搁置记录后，应用 SHALL 在写入前复核工作区状态。

#### Scenario: 确认后无法完整读取状态

- **WHEN** 用户确认有效预览后，本次工作区状态读取失败或超限
- **THEN** 不执行保存或应用命令，命令账本记录本地拒绝及原因
