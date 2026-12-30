# 包体积与启动性能：基线、瘦身清单与复测方法

## 0.11.0 开发分支验收

本节记录开发中的 Windows x64 工作台。安装包与 ZIP 仅用于隔离验证，构建保留仓库已有版本号。已核对打包后的窗口外壳、校验和、更新元数据、受保护草稿的退出恢复和离线仓库重新连接。测试没有安装新版本或触发线上更新。macOS、Linux 和 Windows ARM64 未做实机验收。

### 按关键词查找三万次提交

在 Windows x64、Node.js 22.12.0、Git 2.56.0.windows.4 上，用 [历史测量脚本](../scripts/report-history.mjs) 和 Git 自带的 `fast-import` 创建线性历史。每次查询都验证返回的全部提交号、顺序和受限标记。计时从请求进入仓库服务到解析完成，包含 Git 子进程启动，不含渲染。

以下是 0.7.4 与本轮实现的同仓库对照。每组查询先在两个实现各预热一次，随后交替调换执行顺序，各计 29 次。当时还有本地回归测试在运行。P90 取升序第 27 项。

| 查询与预期结果 | 原中位数 | 本轮中位数 | 原 P90 | 本轮 P90 |
| --- | ---: | ---: | ---: | ---: |
| `change` 命中全部，显示前 200 条 | 391.7 ms | 238.8 ms | 465.2 ms | 302.4 ms |
| `initial-only` 仅命中根提交 | 428.5 ms | 418.8 ms | 565.3 ms | 571.6 ms |

常见词在第 201 次完整命中后可停止读取，29 对样本都更快。根提交查询仍须扫到末尾，仅 13 对样本更快。后者的配对耗时差中位数为 +10.4 ms，尾部耗时也有波动，不能据此判断全量扫描有提速。

独立复测时，切到待测实现后执行 `node scripts/report-history.mjs 30000 29`。复测旧代码时，将本版脚本放到旧版同一位置，保留它对旧版仓库服务的相对引用。脚本为每次调用重建同样的临时历史，输出逐次耗时。若需交替测量，在同一次运行中分别创建两个版本的命令和仓库服务，共用临时目录，按先旧后新、先新后旧的顺序轮换。

### 工作台和打包运行

同一台设备在运行本地测试时做了五轮抽查。窗口使用 Electron 45.2.3、1366 × 770、150% 缩放。下表是单机观察值，磁盘、缓存和后台负载都会影响耗时。

| 场景 | 中位数 | 核对内容 |
| --- | ---: | --- |
| 4,096 行差异 | End 12.8 ms，Home 10.6 ms，下移一行 7.9 ms，编辑草稿 8.3 ms | 选中行、行数、草稿和仓库快照 |
| 大仓库切换 | 刷新 5,035 ms，切到小仓库 1,395 ms，切回 5,044 ms | 64 个标签、3,002 行状态，挂载 101 行，首屏 1 次 status，合计 16 次 |
| 本地解压运行 | 启动到可显示 1,290 ms | 每次创建独立配置目录，未使用安装标记 |

窗口脚本复测方法见下文。打包使用 [发布指南](releasing.md) 的本地构建和校验步骤，再执行 `npm run report:startup -- --runs=5 --json`。多标签及异常恢复用例见[真实窗口重启测试](../tests/ui/workspace-main.test.cjs)和[更新恢复测试](../tests/unit/update-recovery.test.cjs)。应用内更新的适用范围见[更新说明](updates.md#scope-and-behavior)。

## 0.7.2 大改动审阅

2026-12-28 在 Windows x64 上对照 `v0.7.2-beta.1` 与正式版候选代码。两个场景均使用隔离的 Electron 45.2.3 用户目录、生产渲染器、1366 × 770 窗口、150% 缩放和软件渲染。两版先执行 `npm run build`。复测旧版时，复制本节对应的测量脚本及 `tests/support` 探针，保留相对路径。两组测量均检查仓库 HEAD、原始索引、暂存条目、工作区内容、状态和差异。

### 阅读 4,096 行新增代码

执行 [`node scripts/report-diff.mjs 9`](../scripts/report-diff.mjs)。固定旧版主进程，按旧、新、新、旧、旧、新的顺序切换生产渲染器。每次预热两轮，再测九轮。表中是各版本每项 27 次的中位数。[探针](../tests/support/measure-diff.cjs)从派发事件计时到下一次动画帧回调，不含输入设备和显示器延迟。每步检查实际高亮行和提交说明，结束时检查行数及返回主进程的草稿。

| 操作 | 0.7.2-beta.1 | 0.7.2 候选 |
| --- | ---: | ---: |
| End 到末行 | 26.2 ms | 13.0 ms |
| Home 到首行 | 25.4 ms | 11.9 ms |
| 方向键下移一行 | 19.8 ms | 8.0 ms |
| 在提交说明末尾输入一个字符 | 24.3 ms | 8.5 ms |

差异仍保留全部文本节点。未变化的代码行分组可复用，光标移动更新它离开和进入的分组。块头操作和按行选择仍使用当前差异的状态。

### 工作区状态超过 64 KiB

运行 [`node scripts/report-workspace.mjs 5 --long-paths`](../scripts/report-workspace.mjs)。在下节的 10,001 个跟踪文件样例中加长文件名，使状态输出从 60,020 字节增至 90,030 字节。两个版本均返回 3,002 行状态，挂载 101 行，核对 64 个标签和草稿。各版本运行一次，每次五轮。

| 指标 | 0.7.2-beta.1 | 0.7.2 候选 |
| --- | ---: | ---: |
| 首屏 status 命令数 | 2 | 1 |
| 含首屏和五轮操作的 status 命令总数 | 27 | 16 |
| 刷新大仓库中位数 | 5,950 ms | 3,652 ms |
| 切到小仓库中位数 | 949 ms | 961 ms |
| 切回大仓库中位数 | 6,863 ms | 3,763 ms |

大仓库的 11 次读取各省去一次重复扫描。小仓库始终只读一次，未观察到提速。单机磁盘与后台负载会影响耗时，旧版刷新范围为 5,562–6,590 ms，候选版为 3,300–7,757 ms。应优先复核命令数和快照完整性。

## 多仓库与大改动列表

在主仓库执行 `npm run build`，再运行 [`node scripts/report-workspace.mjs`](../scripts/report-workspace.mjs)。默认五轮，可传入 1 到 29 之间的奇数，例如 `node scripts/report-workspace.mjs 15`。脚本只使用临时目录里的两个真实 Git 仓库和独立用户目录。64 个同名标签中，首尾两个在线，各有独立的多行草稿。大仓库有 10,001 个跟踪文件、3,002 行状态，小仓库只跟踪一个文件。

[Electron 探针](../tests/support/measure-workspace.cjs)使用生产界面和正式预加载接口。首屏从加载主进程模块前开始计时，不含 Electron 进程引导。每轮发送一次引用变化通知，随后切到小仓库再切回来。每一步都等待工作区读取完成、活动标签与草稿匹配、出现选中文件及两次绘制回调。结束时核对 64 份草稿、会话顺序、两个仓库的 HEAD、索引原始字节与条目、各文件内容、状态及差异。所有对照均通过这些检查。

### 0.7.0 与 0.7.1 同机对照

2026-12-27 使用 Windows 11 x64、Git 2.45.1、Node.js 24.21.0 和 Electron 45.2.3。窗口内容区为 1366 × 770，系统缩放 150%，关闭硬件加速。复现旧版时，在单独的 `v0.7.0` 检出目录中用 `npm ci` 安装依赖，执行 `npm run prepare:electron` 和 `npm run build`，只复制上述两个测量脚本并保留相对路径。每次运行都用版本 1 会话启动，因此 0.7.1 包含旧会话读取和迁移的开销。

两个版本各运行三次，每次五轮，执行顺序为旧、新、新、旧、旧、新。首屏和工作集按三次运行取中位数，刷新和切换按各版本 15 次操作取中位数。括号内为最小值至最大值。

| 指标 | 0.7.0 | 0.7.1 候选 | 降幅 |
| --- | ---: | ---: | ---: |
| 首屏就绪 | 2,880 ms（2,331–3,139） | 1,578 ms（1,498–1,791） | 45.2% |
| 刷新大仓库 | 1,486 ms（1,298–1,928） | 888 ms（792–1,837） | 40.2% |
| 切到小仓库 | 717 ms（659–755） | 581 ms（532–635） | 19.0% |
| 切回大仓库 | 1,904 ms（1,654–2,273） | 976 ms（929–1,197） | 48.7% |
| 渲染进程工作集，五轮后 | 614 MiB（590–618） | 217 MiB（215–223） | 64.7% |
| 主进程工作集，五轮后 | 169 MiB（168–169） | 163 MiB（162–164） | 3.6% |
| 挂载的文件行 | 3,002 | 101 | 96.6% |
| 页面元素 | 24,838 | 1,646 | 93.4% |
| 读取工作区状态，首屏 / 五轮累计 | 3 / 33 | 1 / 16 | 66.7% / 51.5% |

未暂存区挂载第一页 100 行，暂存区另有 1 行。搜索、选择和计数仍使用完整状态。最快与最慢的刷新时间区间有重叠，单次刷新仍可能受磁盘、系统调度和垃圾回收影响。工作集是操作系统采样值，不能单独用于判断是否存在内存泄漏。

### 连续 15 轮切换

另用 0.7.1 运行一次 15 轮测试，包含 15 次刷新、30 次切换。首屏后及第 5、10、15 轮结束时，渲染进程工作集分别为 137、216、225、219 MiB，主进程分别为 157、166、161、168 MiB。第 5 至 15 轮的渲染进程工作集在 216–230 MiB 之间。刷新、切到小仓库、切回大仓库的中位数分别为 949、666、1,073 ms。64 份草稿仍与各自路径匹配，退出时会话已迁移到受保护格式，两个仓库的文件与索引校验通过。

### 29 轮连续操作复查

完成退出保存与文件历史修复后，按上面相同的仓库配置执行 `node scripts/report-workspace.mjs 29`。29 次刷新、58 次切换加首屏总共读取 88 次工作区状态。第 5、15、29 轮结束时，渲染进程工作集为 221、235、240 MiB，主进程为 165、168、178 MiB。第 5 轮起渲染进程工作集在 219–241 MiB 之间。会话已转为版本 2，两仓库的文件与索引未变。

这轮运行期间还在执行回归测试，用于检查长时间切换下的草稿归属、状态读取次数和内存变化。它不参与上面的配对速度比较，也不足以排除更长时间运行后的内存增长。

## 0.7.1 渲染层拆包

使用 `npm run build` 查看每个文件的体积。检查 `dist/index.html` 中的入口和 `modulepreload`，加总这些脚本，再按语言计入启动时请求的翻译表。按打包文件的实际字节数求和，换算成十进制 kB 后保留两位小数，不含 CSS。没有改动 Vite 的默认警告阈值。

| 构建 | 入口 JS | 中文首屏 JS | 英文首屏 JS |
| --- | ---: | ---: | ---: |
| 0.7.0 | 712.09 | 712.09 | 712.09 |
| 0.7.1 候选 | 268.31 | 572.71 | 722.20 |

0.7.1 的最大脚本为 268.31 kB，构建不再出现 500 kB 警告。中文首屏加载入口、React、图标和运行时共 572,707 字节。英文额外读取 149,496 字节的翻译表。与 0.7.0 相比，中文首屏脚本减少 19.6%，英文首屏脚本增加 1.4%。设置、克隆和工作树面板分别在打开时读取 10.69、3.96 和 14.00 kB 的脚本。

[真实窗口测试](../tests/ui/workspace-main.test.cjs)拦截一次设置面板或翻译表加载，检查弹窗焦点、重试、语言保存和草稿。上述时延涵盖状态读取和列表渲染，不能单独归因于拆包。

## 历史启动与包体积记录

本文是 0.6.4-beta.1 的一次**测量记录**（2026-11-19 补上清单第 1 条的落地结果，见 3.1）：先给出可复现的基线数字，再按「收益 / 风险」列出瘦身与提速清单，最后写清下次怎么复测。
所有数字都是本机实测（Windows 11 / Node 24.21 / electron 45.2.3 / electron-builder 26.0.12），不是估算；标注「估算」的条目会单独说明。

## 0. 一句话结论

- 安装包 **113.6 MB → 102.1 MB**（−12.1 MB，−10.1%），ZIP **151.2 MB → 135.4 MB**（−16.5 MB，−10.4%），解压后磁盘占用 **384.5 MB → 310.9 MB**（−73.6 MB，−19.1%）。全部来自三条零风险配置改动（见第 4 节）。
- 剩下的 **309.1 MB（99.4%）全是 Electron 运行时**，我们的代码与资源只有 **1.8 MB**。再往下压体积只能动 Electron 自己的 DLL 或换运行时，不是改配置能解决的。
- 启动（模拟安装版）到渲染层就绪 **724 ms**：Electron 自身引导 163 ms、更新服务 36 ms、建窗 108 ms、首屏 104 ms。清单第 1 条（更新服务挪到建窗之后）已于 2026-11-19 落地：**窗口创建提前 34–38 ms，首帧持平**——那 40 ms 从建窗路径挪到了渲染层收尾阶段，一进一出正好抵消（见 3.1，教训是「挪走阻塞」不等于「首屏变快」）。
- 清单里有 3 项**实测后建议不做**：`compression: maximum`（安装包 ±0）、拆渲染层（`react-dom` 占 bundle 72%）、删 Electron DLL（风险高）。理由都在第 6 节。

## 1. 怎么复测（下次优化前后都跑这两条）

```powershell
# 0) 先出产物（约 2–5 分钟）；release/ 被占用时会 EPERM，先关掉所有 GitGlass.exe
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
npm run dist:win

# 1) 体积：产物字节数、解压目录 top 15、app.asar 构成、locale、运行时/自有代码占比
npm run report:size            # 或 node scripts/report-size.mjs --json 存成文件做 diff

# 2) 启动：3 次取中位数（--installed 模拟安装版，会临时补 resources/gitglass-installed）
npm run report:startup
npm run report:startup -- --installed
```

- `report:size` 只读 `release/`，不构建不联网，秒级返回；`app.asar` 的目录树是手工解析 asar 头（pickle 格式），不依赖 `asar` 包。
- `report:startup` 每次都用临时 `--user-data-dir` 冷启动打包后的 `GitGlass.exe`，跑完杀掉整棵进程树；它靠 `electron/startup-probe.cjs`（`GITGLASS_STARTUP_PROBE` 未设置时是空函数）记录阶段时间戳与 `app.getAppMetrics()`。
- **对比纪律**：同一台机器、同一电源模式、连着跑；3 次运行之间 total 的波动可达 ±100 ms，**小于 150 ms 的差异不要当成结论**。要证明某次优化有效，改动前后各跑 3 次并比阶段中位数，而不是只比 total。

当前版本的建窗耗时按 `whenReady` 到 `window-created` 计算。对更新服务先于窗口就绪的旧版记录，仍从 `updates-ready` 起算。更新服务就绪时间相对 `whenReady` 计算，可能与建窗、首屏渲染重叠，不应和它们相加。下文的旧版实测数据保留当时的口径。

## 2. 体积基线

### 2.1 产物

| 指标 | 基线（0.6.4-beta.1 原配置） | 现在（本 PR 之后） | 变化 |
| --- | --- | --- | --- |
| 安装包 `GitGlass-Setup-*-x64.exe` | 119,134,357 B（113.6 MB） | 107,054,582 B（102.1 MB） | −12.1 MB（−10.1%） |
| 便携 ZIP `GitGlass-*-win-x64.zip` | 158,509,149 B（151.2 MB） | 142,003,757 B（135.4 MB） | −16.5 MB（−10.4%） |
| 解压目录 `release/win-unpacked/` | 384.5 MB / 74 个文件 | 310.9 MB / 21 个文件 | −73.6 MB（−19.1%） |
| `resources/app.asar` | 27.7 MB / 4962 个文件 | 1.8 MB / 286 个文件 | −25.9 MB（−93.5%） |
| `locales/` | 55 个语言包 / 48.8 MB | 2 个 / 1.1 MB | −47.7 MB |
| 安装后磁盘占用（≈ 解压目录 + 卸载器） | 约 395 MB | 约 320 MB | −75 MB 量级 |

> 重建同一份配置时，签名时间戳会让字节数抖动几百字节（例如安装包两次构建差 145 B），对比时按 MB 看。

### 2.2 收益归因（三次单独构建实测，不是估算）

| 改动 | 安装包 | ZIP | 解压后 |
| --- | --- | --- | --- |
| 只保留 `zh-CN` + `en-US` 两个 locale | −8.1 MB | −11.1 MB | −47.7 MB |
| 再把 `@phosphor-icons` / `react` / `react-dom` / `scheduler` 排除出包 | −3.2 MB | −4.5 MB | −25.0 MB |
| 再排除所有 `*.map`（全部来自 `electron-updater` 的依赖链） | −0.1 MB | −0.2 MB | −0.9 MB |
| **合计** | **−12.1 MB** | **−16.5 MB** | **−73.6 MB** |

值得记住的比例：25 MB 的 `node_modules` 压进安装包只值 3.2 MB（React 的 `.js` / `.d.ts` 压缩率极高），而 47.7 MB 的 locale 值 8.1 MB。**「体积」和「压缩后体积」不是一回事**，这也是下面 `compression: maximum` 没效果的原因。

### 2.3 解压目录构成（现在，310.9 MB）

| 项 | 大小 | 占比 |
| --- | --- | --- |
| `GitGlass.exe`（Electron 主二进制） | 238.2 MB | 76.6% |
| `dxcompiler.dll` | 24.6 MB | 7.9% |
| `resources.pak` | 12.8 MB | 4.1% |
| `icudtl.dat` | 10.3 MB | 3.3% |
| `LICENSES.chromium.html` | 5.4 MB | 1.8% |
| `vk_swiftshader.dll` | 5.2 MB | 1.7% |
| `d3dcompiler_47.dll` | 4.5 MB | 1.5% |
| `ffmpeg.dll` | 3.0 MB | 1.0% |
| `resources/`（`app.asar` + `elevate.exe` + `app-update.yml`） | 1.9 MB | 0.6% |
| `locales/`（2 个） | 1.1 MB | 0.4% |
| `vulkan-1.dll` / `chrome_*_percent.pak` / `v8_context_snapshot.bin` / `electron_wer.dll` | 约 2.5 MB | 0.8% |

**归属**：Electron 运行时 **309.1 MB（99.4%）**，我们的代码与资源（`app.asar`）**1.8 MB（0.6%）**。
基线时这个比例是 356.8 MB（92.8%）对 27.7 MB（7.2%）。

### 2.4 `app.asar` 内部构成

| 目录/包 | 基线 | 现在 | 说明 |
| --- | --- | --- | --- |
| `node_modules/` | 25.9 MB（97.9%） | 1.1 MB（67.3%） | 见下表 |
| `dist/`（渲染层构建产物） | 422.5 KB | 422.5 KB | `index.js` 343.4 KB + `index.css` 50.7 KB + 图标 |
| `electron/`（主进程） | 91.1 KB | 92.8 KB | 13 个 `.cjs`（含启动探针） |
| `public/`（图标） | 37.0 KB | 37.0 KB | 与 `dist/` 里的同名图标重复，见清单第 7 项 |
| `LICENSE` / `package.json` | 11.6 KB | 11.6 KB | — |

`node_modules` 明细：

| 包 | 基线 | 现在 | 结论 |
| --- | --- | --- | --- |
| `@phosphor-icons/react` | 15.9 MB | — | Vite 已把用到的 20 个图标打进 `dist/`，整包是死重量 |
| `react-dom` | 7.7 MB | — | 同上（含 900 KB sourcemap） |
| `react` | 173.3 KB | — | 同上 |
| `scheduler` | 80.3 KB | — | `react-dom` 的传递依赖，同样已打进 bundle |
| `js-yaml` | 929.0 KB | 387.4 KB | `electron-updater` 读 `latest.yml` 的真实依赖，必须留 |
| `electron-updater` | 593.9 KB | 266.1 KB | 运行时必需 |
| `argparse` / `semver` / `builder-util-runtime` / `fs-extra` / `sax` / `lodash.isequal` / `graceful-fs` / `debug` | 约 800 KB | 约 470 KB | 都是 `electron-updater` 的传递依赖 |

**`build.files` 白名单本身是有效的**：基线包里也没有 `docs/`、`tests/`、`scripts/`、`src/`、`.github/`（实测 0 个条目），所以「收紧白名单」这一步原本就是达标的。
但基线里有 50 个 `*.map`（合计 1.0 MB）—— 全部来自 `electron-updater` 的依赖链（`js-yaml` 554 KB、`electron-updater` 336 KB、`builder-util-runtime` 110 KB、`lazy-val` 1 KB），与 `react` 无关，排除 React 并不能带走它们，所以单独加了 `!**/*.map`（第 4 节第 3 条）。

## 3. 启动基线

测量口径：`release/win-unpacked/GitGlass.exe` 冷启动（每次新建 `--user-data-dir`），外部墙钟从 `spawn` 到渲染层就绪；阶段时间戳来自进程内探针，相对 `main.cjs` 开始执行。

| 阶段 | 基线（未安装：更新服务跳过） | 基线（模拟安装版） | 现在（未安装） | 现在（模拟安装版） |
| --- | --- | --- | --- | --- |
| 进程启动 → 渲染层就绪（中位数） | 828 ms | 830 ms | 747 ms | **724 ms** |
| 其中 Electron 自身引导（`main.cjs` 之前） | 200 ms | 200 ms | 174 ms | 163 ms |
| 其中更新服务 `updates.initialize()` | 2 ms | **48 ms** | 2 ms | **36 ms** |
| 其中建窗（`updates-ready` → `new BrowserWindow`） | 160 ms | 150 ms | 143 ms | 108 ms |
| 其中首屏（`window-created` → 渲染层就绪） | 111 ms | 100 ms | 127 ms | 104 ms |
| 3 次 total 的实际范围 | 775–981 | 773–840 | 726–842 | 704–772 |

内存（`app.getAppMetrics()` 的工作集，渲染层就绪时刻，模拟安装版）：

| 进程 | 基线 | 现在 |
| --- | --- | --- |
| Browser（主进程） | 142.3 MB（峰值 143.9 MB） | 130.9 MB（峰值 132.9 MB） |
| Tab（渲染进程） | 73.7 MB | 72.5 MB |
| GPU | 90.1 MB | 86.6 MB |
| Utility（网络、代理解析两个进程，取各自中位数） | 53.5 MB | 54.6 MB |

四个进程的工作集合计约 **400 MB**（含 Chromium 的共享页，任务管理器里的「内存」通常更低）。这就是「整体 500 MB」的来源：**不是我们的代码，是 Chromium 的多进程模型**。

三条读数说明：

1. **`ready-to-show` 不是稳定信号。** 基线构建里它和 `did-finish-load` 同时出现（都在 613 ms，相差 <1 ms）；改造后的构建里只观测到 `did-finish-load`。脚本因此两个标记都记，优先用 `ready-to-show`，缺失时退到 `did-finish-load`（两者同时出现时相差 <1 ms，可以互换比较）。
2. **total 的差值不要归因到单个改动。** 安装版口径两次测量区间不重叠（773–840 → 704–772），可以确认「改造后没有变慢、确实快了几十到一百毫秒」，合理归因是 `app.asar` 从 4962 个文件降到 286 个（少读目录项、少映射 26 MB），但没有单点证据，别写进验收标准。
3. **更新服务的 36–48 ms 是唯一稳定可复现的阻塞项**：未安装时 1–2 ms、安装版 35–48 ms，六次运行无重叠。它卡在 `new BrowserWindow` 之前，所以 100% 落在首屏之前。已于 2026-11-19 挪到建窗之后，实测结果见 3.1。

### 3.1 更新服务延后到建窗之后（2026-11-19 落地）

原来 `electron/main.cjs` 的顺序是「构造 `UpdateService`（含 `require('electron-updater')` 与 `NsisUpdater` 实例）→ `await updates.initialize()` → `new BrowserWindow()`」。现在先建窗并开始加载页面，页面开始加载之后才启动服务（不 await）：`update:*` 请求排队等 `updatesReady`，`update:state` 在此之前返回 `pendingUpdateState()`（结构完整的 `phase: 'loading'` 占位状态）。

**结构性证据**：同一份二进制，用环境变量切换三种顺序交替各跑 8 次（临时测量开关，未提交；差异在同一个二进制里，因此不受机器负载漂移影响）：

| 阶段时间戳（相对 `main.cjs` 载入） | 旧顺序（建窗前初始化） | 建窗后立即启动 | **加载后启动（已落地）** |
| --- | --- | --- | --- |
| `whenReady` | 258 ms | 249 ms | 253 ms |
| `window-created` | 382 ms | 344 ms | **344 ms** |
| `did-finish-load` | 493 ms | 479 ms | **472 ms** |
| `updates-ready` | 295 ms | 411 ms | **511 ms** |
| `whenReady` → `window-created` | 124 ms | 93 ms | **93 ms** |
| `window-created` → `did-finish-load` | 110 ms | 133 ms | 129 ms |

读法：`updates-ready` 从「建窗之前」（295 < 382）变成「首帧之后」（511 > 472），这是顺序改变的直接证据；`whenReady` → `window-created` 少了 31 ms，正是被挪走的那一段。另一轮 12 对交替测量（旧/新两种模式）复现了同一结论：`window-created` 374 → 340 ms（−34 ms）、`did-finish-load` 461 → 472 ms（+11 ms）。

**诚实的结论**：

- **窗口创建提前 34–38 ms**，两轮独立测量一致（374 → 340；382 → 344）。用户看到窗口框架的时间确实早了。
- **首帧没有变快**：`did-finish-load` 两轮分别是 +11 ms 和 −21 ms，都被 ±20 ms 的噪声吞掉。被挪走的 40 ms 落进了渲染层收尾阶段（`window-created` → `did-finish-load` 110 → 129 ms），一进一出正好抵消。
- 因此这次改动的价值是**语义性**的，不是「首屏快 40 ms」：
  - 窗口不再等待任何更新逻辑。`initialize()` 在缓存了待安装更新时会调用 `updater.restore()`，对安装包做 sha512 校验（100 MB 量级）；旧顺序下这段会**整段**挡在建窗前面，新顺序下窗口完全不受影响。这条没实测（要构造 100 MB 的缓存包），是代码路径上的保证。
  - `update:*` 请求改为排队，`update:state` 立刻拿到结构完整的占位状态；`updatesReady` 永不 reject，初始化失败也只会降级成「不可用」。
- 没有选「建窗后立刻启动」：数值上和「加载后启动」等价（344 / 345 ms），但后者的同步工作落在渲染层收尾之后，对 `did-finish-load` 更友好。
- **教训（写给下次）**：把一段阻塞从 A 挪到 B，只有在 B 不在关键路径上时才等于「变快」。这次 B（渲染层收尾）仍在关键路径上，所以总量没变——判断这类改动要看阶段时间戳，不能只看 total。

**单跑 3 次为什么看不出来**：改动前后各跑 `npm run report:startup -- --installed` 3 次，中位数是 690 ms → 693 ms。跨会话的机器负载漂移（实测单次 total 可在 590–830 ms 之间跳）远大于 34 ms，**只有交替 A/B 才测得出来**。这也是第 1 节「对比纪律」的由来。

**失败路径与幂等**（有单测覆盖，见 `tests/unit/update-service.test.cjs` 的 `deferred update service startup` 三例）：

- `getState()` 在 `initialize()` 之前调用返回完整结构、不抛错；服务还没构造时主进程用 `pendingUpdateState()` 顶上，键集与真实状态完全一致。
- `check` / `download` / `install` 在服务未就绪时排到 `updatesReady` 之后；服务根本没启动（页面加载卡死且 10 秒兜底计时器还没到）时直接返回「更新服务正在准备，请稍候。」
- `initialize()` 抛错时 `UpdateService#start()` 把服务降级成「不支持」，保留中文提示 `更新服务暂时不可用，请重启应用后再试。`，状态结构不变，且**不会产生 unhandled rejection**（`updatesReady` 永远 resolve）。
- `update:resume` / `update:resume-consumed` 仍然只读写 `updateStore`，时序未变：重启草稿在窗口加载前就可读。

## 4. 已落地（本 PR，零风险）

| 项 | 改动 | 实测收益 | 风险 |
| --- | --- | --- | --- |
| 只保留两个 Electron locale | `build.electronLanguages: ["zh-CN", "en-US"]` | 安装包 −8.1 MB、ZIP −11.1 MB、解压后 −47.7 MB | 无：界面只有中文，缺的语言包会回退到 `en-US`，不影响启动与渲染 |
| 渲染层依赖不重复进包 | `build.files` 增加 `!node_modules/{@phosphor-icons,react,react-dom,scheduler}/**` | 安装包 −3.2 MB、ZIP −4.5 MB、`app.asar` −25.0 MB | 低：这些包只被 `src/` 以 ESM 引入、由 Vite 打进 `dist/`；主进程与 preload 都不 `require` 它们（已核对，且改造后的包实测能正常渲染） |
| 排除调试用 sourcemap | `build.files` 增加 `!**/*.map` | 安装包 −0.1 MB、ZIP −0.2 MB、`app.asar` −0.9 MB | 无：`.map` 只在调试时用，运行期不读 |

三条都不改产品代码、不改依赖清单、不改版本号；`tests/release/packaging-config.test.cjs` 与 `tests/release/size-performance-report.test.mjs` 守住这几条配置，防止有人改回去。

## 5. 清单（按「收益 / 风险」排序）

| # | 项 | 收益 | 风险 | 要改什么 |
| --- | --- | --- | --- | --- |
| 1 | ✅ **已落地（2026-11-19）**：更新服务延后到建窗之后 | **窗口创建提前 34–38 ms**；首帧持平（那 40 ms 挪进了渲染层收尾阶段，见 3.1）。语义收益：窗口不再等待 `updater.restore()` 这类可能耗时数秒的更新逻辑 | 已落地。`update:state` 在服务就绪前返回占位状态；其余 `update:*` 排队等 `updatesReady`；初始化失败降级成「不可用」，不会 unhandled rejection；`update:resume` 时序不变 | `electron/main.cjs`、`electron/update-service.cjs`、`tests/unit/update-service.test.cjs` |
| 2 | 删掉用不到的 Electron DLL（`dxcompiler.dll` 24.6 MB、`vk_swiftshader.dll` 5.2 MB、`vulkan-1.dll` 0.9 MB） | 解压后 **−30.7 MB**，安装包预计 −8~10 MB（估算：按 locale 的压缩比外推） | **高**：SwiftShader 是显卡驱动异常时的软件回退，DXC 被 ANGLE/WebGPU 用；删了在部分机器上会黑屏或无法渲染，需要大量真机验证 | `afterPack` 钩子删文件（它们不在 `app.asar` 里，`build.files` 管不到） |
| 3 | ✅ **已落地（2026-11-19）**：运行期依赖归类 | 语义正确性（体积不变）：`react` / `react-dom` / `@phosphor-icons/react` 移到 `devDependencies`，`dependencies` 只剩主进程真的 `require` 的 `electron-updater` + `semver`；`build.files` 里的 `!node_modules/react/**` 从「唯一手段」变成双保险 | 已落地。`app.asar` 与基线完全一致（1.8 MB / 286 个文件，`node_modules/` 里只剩 electron-updater 的依赖链，**没有** react / react-dom / scheduler / @phosphor-icons）；`npm ci --dry-run` 通过，构建、51 文件 / 323 用例、覆盖率门槛全绿 | `package.json` + `package-lock.json`（lock 只改 10 行：三条从 `dependencies` 移到 `devDependencies`、四个包的 `dev` 标记翻转；`scheduler` 是 `react-dom` 的传递依赖，自动跟随） |
| 4 | `compression: maximum` | **实测 ≈ 0**：安装包 +455 B（噪声内），ZIP −393 KB（−0.25%），构建时间明显变长 | 低（只是慢） | 不建议落地，见第 6 节 |
| 5 | 渲染层按需加载（历史审阅面板拆包） | 上限很小：`main.jsx` 只占 bundle 源码的 13.2%，历史审阅相关组件约占其中 9.5%（≈4 KB min / ≈1.5 KB gzip） | 低-中：拆包会引入异步边界与首屏骨架，交互变复杂 | 不建议做，见第 6 节 |
| 6 | 用内联 SVG 替掉 `@phosphor-icons/react`（20 个图标） | 源码 49.5 KB（占 bundle 5.8%），min 后约 −15 KB / gzip ≈ −5 KB | 低：纯替换，但要逐个核对视觉 | `src/main.jsx`、`src/app-updates.jsx`、`src/recent-repositories-menu.jsx`；收益太小，优先级低于第 1 项 |
| 7 | `public/` 与 `dist/` 的图标重复 | 约 37 KB（忽略不计） | 低 | 不值得做 |
| 8 | 内存：命令账本虚拟列表、超大仓库 watcher 降噪 | 账本 300 条全量渲染 → 虚拟列表，可省渲染进程内存与滚动卡顿；watcher 已在 0.6.3 做过 800 ms 去抖，只剩 `objects/` 降噪 | 中（交互回归风险） | 产品代码；属于 0.6.5 的结构债，不在本次范围 |

**如果只做一件事**：第 1、3 项都已落地（启动提速 + 依赖语义；第 3 项不改一个字节，纯粹是把清单说对，顺带让 `npm list --omit=dev` 的输出等于"真实运行期依赖"）。剩下已经没有「零风险又省得多」的项了：第 2 项虽然一次能省 30 MB，但需要显卡兼容性真机矩阵，风险远大于收益。

## 6. 为什么不建议做（负结果，省得下次再试）

- **`compression: maximum`**：实测安装包 119,134,357 → 119,134,812 B（**+455 B**），ZIP 158,509,149 → 158,106,478 B（**−393 KB，−0.25%**），而 NSIS 构建时间明显变长。NSIS 目标本来就是 LZMA solid 压缩，`compression` 主要影响 zip/7z 目标。electron-builder 自己的文档也写着「maximum 不会带来明显体积差异，但会增加构建时间」——这次用数字确认了。
- **拆渲染层**：实测 bundle 源码构成是 `react-dom` 72.4%、`src/main.jsx` 13.2%、`@phosphor-icons/react` 5.8%、`react` 2.2%、`src/` 其他模块 5.2%。343 KB 的 JS 里四分之三是 React 本身，按功能拆包拆不出体积，只能拆出复杂度。
- **删 `LICENSES.chromium.html`（5.4 MB）**：Chromium 的许可证文件，属于分发合规要求，不建议动。
- **继续挤 `electron-updater` 的 1.1 MB**：`js-yaml`（387 KB）是读 `latest.yml` 的真实依赖，`electron-updater`（266 KB）里是多平台 provider，删哪个都可能让某条更新路径静默失效，收益 1 MB 量级，不值得。

## 7. 测量方法与已知坑

### 7.1 两层计时

| 层 | 怎么做 | 得到什么 |
| --- | --- | --- |
| 外部墙钟 | `spawn` 打包后的 `GitGlass.exe`，轮询探针文件，直到出现就绪标记 | total（含 Electron 自身引导，这是用户真正感受到的时间） |
| 进程内探针 | `electron/startup-probe.cjs` 写 JSON Lines：`whenReady` / `updates-ready` / `window-created` / `did-finish-load` / `ready-to-show`，并附 `app.getAppMetrics()` | 阶段拆分与内存；探针在 `GITGLASS_STARTUP_PROBE` 未设置时是空函数 |

探针是**唯一**为测量进入产品代码的改动（`electron/main.cjs` 里 3 处 `startupProbe(...)` 调用 + 1 个注册两个监听的条件分支），全部由环境变量开关控制，未设置时不写文件、不注册监听、不改启动顺序。

### 7.2 踩过的坑（下次别重复）

1. **`ready-to-show` 是 `BrowserWindow` 的事件，不是 `webContents` 的。** 挂在 `webContents` 上时偶尔能触发、偶尔不能，看起来像「有时 1100 ms、有时根本不来」。现在挂在 `mainWindow` 上，并额外记 `did-finish-load` 兜底。
2. **`win-unpacked` 不是安装版。** 主进程用 `resources/gitglass-installed` 判断「是否安装版」，没有这个标记时更新服务直接按「不支持」跳过（`updates.initialize()` 只要 1–2 ms），会把启动测快。`--installed` 会临时补上这个标记，跑完删除。
3. **`release/` 被占用时构建会 `EPERM`。** 之前的测量进程没杀干净，`electron-builder` 删不掉 `GitGlass.exe`。跑 `dist:win` 前先确认 `Get-Process GitGlass` 为空；`report:startup` 自己会杀干净（`taskkill /T /F`）。
4. **本机 `node_modules` 是 junction，`electron-builder` 会挂。** 从 worktree 里跑 `npm list`（electron-builder 靠它收集生产依赖）时，npm 把 `builder-util-runtime` 的 `debug` / `sax` 报成 `missing`，构建直接以 `dependency path is undefined` 失败。绕法是让 `npm list` 用主仓库的真实路径：本机临时加了个 `npm.cmd` 垫片，只在 `list` 子命令后追加 `--prefix <主仓库>`。**CI（全新 `npm ci`，无 junction）不需要这个垫片**，所以没有提交。
5. **不要用 PowerShell 的 `Set-Content -Encoding utf8` 改 `package.json`**：会写 BOM，`app-builder.exe` 读不了，报 `readObjectStart: expect { or n, but found ...`。要用无 BOM 的 UTF-8 写。

## 8. 下次优化的对照表

| 想验证的事 | 看哪个数 | 当前基线 |
| --- | --- | --- |
| 安装包是否变小 | `report:size` 第一张表的 `.exe` 字节数 | 107,054,582 B |
| 便携版是否变小 | 同上 `.zip` | 142,003,757 B |
| 用户安装后占多少磁盘 | `win-unpacked` 总计 | 310.9 MB |
| 我们自己写了多少东西 | `app.asar` 解包字节数 | 1.7 MB |
| 首屏是否变快 | `report:startup --installed` 的 `did-finish-load` 时间戳 | 472–523 ms（相对 `main.cjs` 载入；跨会话波动 ±60 ms，要交替 A/B 才测得准） |
| 窗口是否更早出现 | 同表的 `window-created` 时间戳 | 344 ms（改造前 382 ms） |
| 更新服务是否还在阻塞首屏 | 同表的 `updates-ready` 与 `window-created` 的先后 | 已在首帧之后（`updates-ready` > `did-finish-load`） |
| 内存是否变差 | 同表的内存段 + 峰值工作集 | Browser 125.6–130.9 MB / 峰值 133.0 MB |
| 关于「total 中位数」 | 脚本优先用 `ready-to-show`、缺失时用 `did-finish-load` | 两个标记会跨构建漂移（有时只有后者），**total 不适合跨日对比**，看阶段时间戳 |
