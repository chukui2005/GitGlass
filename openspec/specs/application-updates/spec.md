# 应用更新

[功能索引](../../../docs/README.md#功能索引) · [更新服务](../../../docs/updates.md#main-process-boundaries) · [更新与安装](../../../tests/unit/update-service.test.cjs)

## Purpose

限制更新适用范围，避免安装中断仓库操作。安装版本和便携版本使用不同的升级方式。用户应能区分下载完成与安装完成，并在仓库空闲时决定何时重启应用。

## Requirements

### Requirement: 安装类型

应用内安装更新 SHALL 限于受支持的 Windows 安装版。

#### Scenario: 便携包启动

- **WHEN** 用户从 ZIP 解压目录打开更新界面
- **THEN** 说明限制，不启动安装器

### Requirement: 下载包校验

应用 SHALL 在安装前重新校验缓存的安装包。

#### Scenario: 下载完成后文件损坏

- **WHEN** 用户点击安装时，缓存文件的校验值与更新元数据不符
- **THEN** 移除损坏的安装包，允许重新下载，当前应用继续运行

### Requirement: 安装时机

安装 SHALL 由用户明确触发且要求仓库操作已经结束。

#### Scenario: 仍有操作执行中

- **WHEN** 用户在仓库请求运行时点击安装
- **THEN** 阻止安装，操作结束后仍需用户再次确认

### Requirement: 版本通道

更新服务 SHALL 仅提供高于当前版本的更新。稳定版只接受稳定版本，Beta 版接受 Beta 版本和稳定版本。

#### Scenario: 检查到预发布版本

- **WHEN** 稳定版检查更新时发现更高的 Beta 版本
- **THEN** 不将该版本作为可安装更新提供

#### Scenario: Beta 用户升级到正式版

- **WHEN** Beta 用户检查到同一版本号对应的正式版，且安装包元数据有效
- **THEN** 将该正式版列为可用更新
