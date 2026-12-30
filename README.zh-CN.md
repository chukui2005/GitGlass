<p align="center">
  <img src="public/logo.svg" width="88" alt="GitGlass 标志" />
</p>

<h1 align="center">GitGlass</h1>

<p align="center"><strong>一款开源的 Windows Git 图形客户端，让你看清每次操作背后的 Git 命令。</strong></p>

<p align="center">查看文件差异、按块暂存、管理分支、浏览提交历史。GitGlass 调用本机 Git，在命令账本中记录实际执行的命令和结果。</p>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

<p align="center"><a href="https://github.com/chukui2005/GitGlass/releases/latest">下载 Windows x64 稳定版</a> · <a href="https://github.com/chukui2005/GitGlass/raw/refs/heads/main/docs/assets/readme/workflow.mp4">下载演示视频（MP4）</a></p>

<!-- section:hero -->

<p align="center"><img src="docs/assets/readme/workflow-30fps.webp" alt="GitGlass 提交演示" /></p>

<!-- section:why-gitglass -->
## 为什么选择 GitGlass

一个文件里既有要提交的修复，又有还在调试的代码？在差异视图中只暂存修复所在的改动块，再切到暂存区核对这次提交的内容。

想知道点击「拉取」后发生了什么？执行前可以查看计划，执行后可以在命令账本里查看 `git pull --ff-only` 的参数和输出。如果本地和远程分支已经分叉，拉取会停止，由你决定如何合并。

<!-- section:features -->
## 功能概览

### 透明执行

- 在命令账本中区分手动操作和后台读取，查看命令参数、工作目录、输出和退出码。
- 排查失败原因时，展开技术详情，复制命令或诊断信息。

### 日常工作区

- 用标签打开多个仓库，按 **Ctrl+Tab** 回到各自的草稿、文件和历史视图，保留原有暂存区。
- 在分支菜单打开「管理工作树」，用独立目录处理另一条分支。新建、锁定、解锁和移除工作树前，都可以先核对实际命令。[了解操作步骤](docs/design.md#并行处理同一仓库的两个任务)
- [工作树目录不可用](docs/design.md#工作树目录不可用)时，核对原路径和 Git 原因，重新连接磁盘或在 Git 中修复关联后点击「复查」。复查不会解锁或移除工作树。
- 按行、改动块或整个文件暂存，批量选择文件，撤销暂存并创建提交。
- 同一区域超过 100 个文件时，按相对路径筛选，在筛选框内用 **Page Up / Page Down** 翻页。“选中本页”会保留其他页的勾选。“暂存所选”按所有勾选项执行，每次最多 200 个文件，路径总长不超过 8192 个字符。
- 创建、切换和合并本地分支，预览获取（Fetch）、拉取（Pull）和推送（Push）操作。
- 在[三栏编辑器](docs/design.md#处理冲突)中逐块保留任一侧或两侧内容，也可手动修改。预览全文后写入工作区，核对后再单独暂存。
- 临时要切换任务时，用 Stash 搁置未提交的改动，回来后再应用到工作区。

### 历史与审阅

- 按关键词、作者、分支或文件筛选提交历史，查看单个文件的演变。
- 比较两次提交，查看改动统计、文件列表和逐行差异。
- 在[代码变更](docs/design.md#搜索代码变更)中查找新增或删除的原文，从命中结果打开提交。
- [对比 PNG 或 JPEG](docs/design.md#对比图片)，用滑块查看前后版本或高亮变化的像素。
- [从历史恢复文件](docs/design.md#从历史恢复文件)，确认整份文本或选中的改动块后写入工作区，保留已暂存版本。
- [比较两个分支](docs/design.md#比较分支)，查看本地分支或远程跟踪分支各自独有的提交数，交换方向核对文件增删。

### 安全与恢复

- 在工作区[恢复遴选或变基](docs/design.md#恢复遴选或变基)。继续、跳过或中止前，先核对提交、受影响路径和实际命令。
- 丢弃单个已跟踪文件的未暂存改动前，先查看差异并输入文件名确认。
- 从 Git 引用日志（reflog）中的历史位置创建救援分支。
- 界面不提供强制推送、删除远程分支或 `git reset --hard` 操作。

<details>
<summary>查看三栏编辑器里的手动修改</summary>

![遴选时编辑第二处冲突。当前字号为 13，传入字号为 14，中栏手动改为 17](docs/assets/readme/conflict-editor-zh-cn.png)

两侧的字号都不合适时，可以直接改中间的合并结果。点「预览合并结果」检查整份文件，写入后再单独暂存。

</details>

### 开发分支中的新功能

以下功能属于 [0.11.0 开发路线](openspec/roadmap.md)。下载版本包含的功能请以对应的发布说明为准。

- 按 **Ctrl+P** 跨页[查找改动文件](docs/design.md#查找改动文件)。同一文件可以分别查看已暂存和未暂存的差异，保留原有勾选和提交草稿。
- 重构前创建[任务检查点](docs/design.md#审阅一次任务的改动)，核对任务前后的变化，分组预览和暂存，分别提交。检查点只在当前会话内有效。
- [连接 GitHub.com](docs/design.md#github-协作)，查看拉取请求、跟踪 Actions 运行和浏览发布记录。创建或合并拉取请求、重跑失败作业均需相应权限和预览确认。
- [检查仓库](docs/design.md#检查仓库)，预测合并冲突，核对 Git LFS 文件和子模块状态。用独立工作树[二分排查回归](docs/design.md#排查回归)，保留当前工作区的文件。

<!-- section:download -->

## 下载与安装

[最新稳定版](https://github.com/chukui2005/GitGlass/releases/latest)提供 Windows x64 安装包和便携 ZIP。

要试用代码变更搜索、图片对比和文件恢复，请选择 [v0.7.3-beta.1](https://github.com/chukui2005/GitGlass/releases/tag/v0.7.3-beta.1)。稳定版不会自动切换到 Beta。

0.7.2 支持比较分支、用三栏编辑器解决冲突，以及继续暂停的遴选或变基。查看[大仓库刷新与长差异导航的性能对照](docs/size-and-performance.md#072-大改动审阅)。

需要安装 Git，并确保命令行可以使用 `git`。Windows 安装包尚未签名，SmartScreen 可能显示“未知发布者”提示。

### NSIS 安装包

1. 从 Releases 页面下载安装程序。
2. 运行安装程序，并在需要时选择安装目录。
3. 从开始菜单或桌面快捷方式启动 GitGlass。

### ZIP 压缩包

1. 从 Releases 页面下载 Windows ZIP 压缩包。
2. 解压到由你管理的目录。
3. 双击 `GitGlass.exe`。

### Git 前置条件

在打开仓库前确认 Git 可用：

```powershell
git --version
```

如果系统没有 Git，GitGlass 会提示你安装 Git。GitGlass 不内置 Git。

<!-- section:screenshots -->

## 命令账本

![GitGlass 命令账本显示一次成功的 git add 操作](docs/assets/readme/command-ledger.png)

按 **Ctrl+J** 打开命令账本，核对 Git 命令、来源、工作目录和退出状态。账本会单独标明本地文件写入和未执行的校验拒绝，冲突编辑器中的正文不会进入记录。

遴选或变基暂停时，展开记录即可回到当前冲突或待处理操作。GitGlass 会先刷新工作区，执行前仍需重新预览并确认。

<!-- section:development -->

## 开发

先安装 Git 和 [.node-version](.node-version) 指定的 Node.js 版本，在仓库根目录执行以下命令。

```powershell
npm ci
npm run prepare:electron
npm run dev
```

[文档导航](docs/README.md) · [功能规范](docs/README.md#功能索引) · [贡献指南](CONTRIBUTING.md) · [发布流程](docs/releasing.md)

<!-- section:security -->
## 安全边界

GitGlass 在本机调用 Git，无需注册 GitGlass 账号。获取、拉取和推送会与配置的远程仓库通信。启用 GitHub 协作并连接后，应用会访问 GitHub.com。令牌只保存在内存中，断开连接、切换仓库或退出应用时清除。公开分享命令账本或诊断信息前，请检查路径、远程地址和输出中是否含有敏感信息。

[会话恢复](docs/design.md#重启后继续工作)默认关闭。在「设置 → 启动与恢复」开启标签恢复后，应用会在本机保存仓库路径、标签顺序和视图。要保存提交草稿，另勾选「同时恢复受保护的提交草稿」。草稿由当前 Windows 账户保护，路径和视图仍可读。请保留原来的 GitGlass 用户数据目录。只复制会话文件到新的配置目录，可能无法恢复草稿。取消勾选会删除普通会话中保存的草稿，当前窗口的编辑内容会保留。

请通过 [GitHub Issues](https://github.com/chukui2005/GitGlass/issues) 报告安全问题。

<!-- section:license -->

## 许可证

采用 [Apache License 2.0](LICENSE) 开源。
