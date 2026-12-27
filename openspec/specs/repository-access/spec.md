# 打开与克隆

[功能索引](../../../docs/README.md#功能索引) · [打开与克隆](../../../docs/architecture.md#opening-and-refreshing-repositories) · [本地打开](../../../tests/integration/recent-repositories.integration.test.cjs) · [克隆](../../../tests/integration/clone-repository.integration.test.cjs)

## Purpose

识别工作树并完整读取文件状态，避免覆盖已有目录或泄露连接凭据。用户可以从本地或远程地址开始工作。克隆失败时要保留原目录，克隆成功时工作台和最近仓库列表应指向同一个根目录。

## Requirements

### Requirement: 打开本地仓库

应用 SHALL 根据所选目录解析 Git 工作树根目录，只把有效的工作树加入最近仓库列表。

#### Scenario: 从子目录进入

- **WHEN** 用户打开已有仓库中的子目录
- **THEN** 工作台打开所属工作树，最近仓库列表将该根目录置顶

#### Scenario: 选择普通目录

- **WHEN** 所选目录不属于任何 Git 工作树
- **THEN** 提示无法打开仓库，最近仓库列表保持不变

### Requirement: 工作区状态完整性

应用 SHALL 仅使用完整的工作区状态生成文件列表和批量暂存的候选路径。

#### Scenario: 首次读取在路径中间截断

- **WHEN** 打开或刷新仓库时，状态输出超过默认上限，但一次扩大上限的重读取得完整结果
- **THEN** 文件列表仅包含重读得到的完整路径，命令账本保留两次读取记录，重读记录省略输出正文

#### Scenario: 重读仍然超限

- **WHEN** 重读后工作区状态仍然被截断，即使最后一个可见路径恰好完整
- **THEN** 报告状态超限，不返回部分文件列表，拒绝依赖该列表的批量暂存和分支切换，保持索引不变

### Requirement: 克隆目标

克隆前 SHALL 检查目标目录是否可用。

#### Scenario: 已有本地文件

- **WHEN** 用户选择非空目录作为克隆目标
- **THEN** 拒绝执行克隆，保留目录原有内容

### Requirement: 凭据保护

应用 SHALL 在调用 Git 前拦截携带内嵌凭据的克隆地址。

#### Scenario: 地址中包含密码

- **WHEN** 用户提交带用户名和密码的 HTTPS 地址
- **THEN** 阻止克隆，命令账本中不出现明文密码

### Requirement: 打开克隆结果

克隆成功后 SHALL 打开工作树根目录。

#### Scenario: 进入新仓库

- **WHEN** 远程仓库成功克隆到空目录
- **THEN** 工作台切换到该仓库，并把根目录加入最近仓库列表
