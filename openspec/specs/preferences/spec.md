# 应用设置

[功能索引](../../../docs/README.md#功能索引) · [桌面偏好](../../../docs/architecture.md#desktop-preferences) · [配置](../../../tests/unit/preferences-store.test.cjs) · [编辑器](../../../tests/integration/editor.integration.test.cjs)

## Purpose

独立管理界面、编辑器和差异阅读偏好。同一套工作台可以按个人习惯显示代码和选择打开文件的程序。恢复一组默认值时其他偏好应保留，阅读选项也应保持代码原义。

## Requirements

### Requirement: 分组偏好

应用 SHALL 分组保存语言、外观、编辑器和差异阅读偏好。

#### Scenario: 重置外观

- **WHEN** 用户恢复外观默认值
- **THEN** 保留原有语言、编辑器和差异阅读设置

### Requirement: 在外部编辑器中定位

应用 SHALL 仅在文件仍位于仓库内、差异快照有效且行号可对应到当前文件时向支持定位的编辑器传递行号。

#### Scenario: 文件已被其他程序修改

- **WHEN** 用户从旧差异打开一个仍存在的文件，但重新读取的快照已经变化
- **THEN** 打开当前文件，省略旧行号

#### Scenario: 文件链接指向仓库外部

- **WHEN** 所选路径经符号链接或目录联接解析到工作树之外
- **THEN** 拒绝打开该路径，不启动编辑器

### Requirement: 差异排版

自动换行 SHALL 保持原始代码行的语义。

#### Scenario: 长行换行

- **WHEN** 一行差异被折成多个视觉行
- **THEN** 行号、复制内容和按行暂存仍对应原始代码行
