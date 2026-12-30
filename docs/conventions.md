# GitGlass 工程规范

[文档导航](README.md) · [贡献流程](../CONTRIBUTING.md) · [工程演进记录](archive/engineering-history.md)

新增文件时先查目录职责。修改行为时，从[功能索引](README.md#功能索引)确认现行规范和测试范围。

## 1. 根目录只放"必须被工具发现"的文件

根目录白名单（新增根目录文件需要在本文件里登记理由）：

| 路径 | 为什么必须在根目录 |
| --- | --- |
| `README.md` / `README.zh-CN.md` | GitHub 仓库首页，双语成对 |
| `CONTRIBUTING.md` | GitHub 会在新建 Issue/PR 时自动展示 |
| `LICENSE` | GitHub 许可证识别 |
| `CHANGELOG.md` | 由发版脚本根据提交信息生成，普通功能和修复 PR 不手动修改 |
| `package.json` / `package-lock.json` | npm 入口 |
| `.node-version` | CI 与本地统一 Node 版本 |
| `.gitignore` | — |
| `index.html` / `vite.config.mjs` | Vite 入口 |
| `eslint.config.mjs` | ESLint flat config；ESLint 只从当前工作目录向上找这个文件名，放别处 `eslint .` 就找不到规则 |
| `tsconfig.json` | `tsc --noEmit` 的入口。不用 `jsconfig.json`：`tsc` 默认只找 `tsconfig.json`，用 jsconfig 每次都得 `-p`，而且将来引入 `.ts` 时不用换文件名 |

版本号以 `package.json` 为准，由 `npm run release` 维护。项目指南放在 `docs/`，功能规范与变更材料放在 `openspec/`。

## 2. 目录职责

```
.github/workflows/   CI：ci.yml（PR 校验）、publish-release.yml（tag → Release）
build/               electron-builder 的 NSIS 资源（installer.nsh），名称由 electron-builder 约定，不要改
openspec/            OpenSpec 配置、现行规范（specs/）与变更（changes/）
docs/                项目指南与历史记录
  README.md            文档导航和功能索引
  architecture.md      架构与模块边界
  design.md            工作台操作、布局与快捷键
  ci-cd.md             GitHub 仓库管理员一次性配置
  releasing.md         发版流程（唯一权威）
  updates.md           应用内更新机制与验收
  size-and-performance.md  包体积、启动性能基线与复测方法
  conventions.md       本文件
  archive/             明确过时、但想留作历史记录的文档
  assets/readme/       放 README 引用的图片和演示媒体（有测试校验这个前缀）
electron/            主进程与 preload：一文件一职责，CommonJS（.cjs）
public/              打包进安装包的静态资源（图标、logo）
scripts/             测试、构建和发布脚本（.mjs），每个脚本都要有对应测试
src/                 渲染层（React），包括工作台组件、领域 hook 与展示逻辑
tests/               见第 4 节
```

## 3. 文档规范

- **命名**：`docs/` 内用小写 kebab-case（`releasing.md`、`ci-cd.md`）。根目录白名单文件沿用 GitHub 约定的大写名。
- 中英文 README 的 `<!-- section:xxx -->` 标记顺序保持一致，见[双语检查](../tests/docs/readme-language-parity.test.cjs)。维护指南与 OpenSpec 正文用中文，架构、CI 和发布指南沿用英文。
- 用户如何操作写在[工作台指南](design.md)，实现细节写在[架构说明](architecture.md)，可观察的结果写在[现行规范](../openspec/specs/)。新需求按 [OpenSpec 流程](README.md#openspec)记录。
- 发布步骤统一维护在[发布指南](releasing.md)。其他页面链接到对应章节。
- 过时但仍有参考价值的资料移到 `docs/archive/`，更新[历史索引](archive/README.md)和原有链接。
- **图片**：README 里引用的图片（markdown 图语法与 `<img>` 标签都算）只允许 `docs/assets/readme/` 与 `public/` 两个前缀，且文件必须已提交（`tests/docs/readme-language-parity.test.cjs` 校验）。
  `public/logo.svg` 是唯一副本：README 的 logo `<img>` 直接指向它，改图标只改这一处（原先的 `docs/assets/readme/logo.svg` 副本已删除）。

## 4. 测试规范

按"测试代价"分层，不按功能堆在一起：

```
tests/
  unit/        纯逻辑：不启动 Electron、不碰真实 git 仓库
  ui/          渲染断言：Electron 探针（真窗口）或 @testing-library/react（jsdom）
  integration/ 真实 git：在临时目录里执行 git 命令，带 .integration.test.cjs 后缀
  release/     打包/工作流/校验和/发版脚本的配置断言
  docs/        文档一致性（中英 README、文案）
  support/     上述测试共用的探针、假桥与 fixture（不是测试用例）
```

- **命名**：`<area>.<kind>.test.{cjs,mjs}`，`kind` 只在 `integration` 层出现（如 `remote-sync.integration.test.cjs`）。
- **路径约定**：子目录里的测试引用仓库根用 `path.join(__dirname, '..', '..')`，引用共用探针用 `path.join(__dirname, '..', 'support', ...)`，引用脚本用 `../../scripts/xxx.mjs`。
- **两条渲染路线，先选便宜的**：断言组件自身的行为/结构/可访问名称时，用 `@testing-library/react` 真渲染（0.6.5 起），文件头写 `// @vitest-environment jsdom`，用 `tests/support/render-app.mjs` 里的 `renderApp()` 装上 `window.gitglass` 假桥（`tests/support/gitglass-stub.mjs`）再挂载 `<App />`；需要真实 Electron 才能验证的东西（窗口拖拽、CSS 计算样式、安装器、contextBridge）才写 `tests/support/*-preload.cjs` + 真启动探针。
- **不读源码文本**：`expect(source).toContain('<div className=…')` 这类断言删一行文案就会红、逻辑失效却不会红，禁止新增。只有**样式契约**（CSS 规则本身：哪一格滚动、窄到什么程度隐藏哪段）才读 `src/styles.css`，统一放在 `tests/ui/style-contracts.test.cjs`。
- **禁止固定延时**：UI 探针统一用轮询（参考 `tests/support/update-ui.cjs` 里的 `waitUntil`），渲染测试用 `await waitFor(...)` / `findBy*`，超时信息里带最后观测值——CI 冷启动比本地慢，`pause(250)` 一定会翻车。
- **探针窗口 ≠ 产品窗口**：`tests/support/*.cjs` 自己建 `BrowserWindow`，**不复制** `titleBarStyle` / `titleBarOverlay` / `icon`，也不移除原生菜单，所以弹出来的窗口是原生 Windows 标题栏 + Electron 的原子图标。看真实外观请跑 `npm run dist:win` 后的 `release/win-unpacked/GitGlass.exe`。外壳事实（exe 名、打包版本、无原生菜单、Overlay 可见）的自动化覆盖在 `tests/ui/electron-shell.test.cjs`——直接启动打包产物断言，CI 在 `dist:win` 之后单独运行。不要给探针加"模拟外壳"开关。
- **禁止版本硬编码**：测试不得写死当前版本号。需要版本时从 `package.json` 读（`tests/release/release-checksums.test.mjs` 是范例）——版本一改，硬编码的测试必红。
- **不访问外网**：需要网络的逻辑用本地 `http://127.0.0.1:<port>` 假服务或 mock。

## 5. 本地快测与合并检查

| 场景 | 命令 |
| --- | --- |
| 提交前并行检查代码规范、类型和相关用例 | `npm run check` |
| 先看自动选中的测试文件 | `node scripts/test-changed.mjs --list` |
| 只跑相关测试，补一个真实窗口用例 | `npm run test:changed -- tests/ui/github-window.test.cjs` |
| 把当前分支已提交的改动也纳入选例 | `node scripts/test-changed.mjs --branch` |
| 只复现一个失败文件 | `npm test -- tests/unit/file-labels.test.mjs` |
| 在本地复现完整回归和覆盖率 | `npm run test:coverage` |

[选例脚本](../scripts/test-changed.mjs)优先检查已暂存、未暂存和未忽略的新文件。工作树干净时，比较当前分支与本地 `main` 的共同祖先。没有本地 `main` 时用 `origin/main`。加 `--branch` 会把已提交的分支改动也算进去。

脚本跟踪字面量导入、再导出、动态 `import()` 和 CommonJS `require()`，补充文档、样式和打包检查。它无法穷举运行时路径、IPC 和独立窗口。用 `--list` 核对范围，按需显式补充文件。涉及索引写入、引用更新等操作时，应覆盖对应的真实仓库用例。若有改动但没有匹配测试，命令会报错并提示指定文件。

轻量文件最多两个并行工作进程。真实 Git 和原生窗口在同一台运行器上逐个执行。窗口组在每次 Vitest 启动时构建一次，探针直接读取本轮 `dist/`。新增窗口探针无需在单个用例里调用构建。成品启动检查单独使用 `release/win-unpacked/`。

PR 和主线始终跑完整集合。每份测试报告只合并一次，文件清单对齐后用全局覆盖率判定结果，详见 [CI 检查](ci-cd.md#what-the-required-check-runs)。本地无需依次执行 `npm test` 和 `npm run test:coverage`。

| 门禁 | 配置文件 | 当前门槛 |
| --- | --- | --- |
| `npm run lint`（`lint:fix` 自动修） | `eslint.config.mjs` | **0 error**；`react-hooks/exhaustive-deps` 设为 warn，允许存在 |
| `npm run typecheck` | `tsconfig.json` | **0 error**（`strict: false`，先挡住真实类型错误） |
| `npm run test:coverage` | `vite.config.mjs` 的 `test.coverage` | statements / branches / functions / lines **各 50%** |

约定：

- **不要用 `eslint-disable` 大面积压规则。** 确需 disable 时只覆盖最小范围，并在同一行写 `-- 理由`（例：`// eslint-disable-next-line no-control-regex -- 这里就是要匹配控制字符`）。
- **不要用 `// @ts-ignore`。** 只有第三方类型边界确实无法标注时才用，且同一行写理由；优先补 JSDoc `@param` / `@returns` / `@typedef`。
- `tsc` 的 `include` 覆盖**主进程 + 已经有单测的纯逻辑模块 + `src/use-*.js` 的领域 hook**。`src/main.jsx` 与 `src/workbench-ui.jsx` 暂不纳入：JSX 类型化要先补 `@types/react` / `@types/react-dom`（见 [improvement-plan.md](archive/improvement-plan.md)）。
- 覆盖率 `include` 是 `src/**/*.{js,jsx}` + `electron/**/*.{cjs,mjs}`，包含预览与执行共用的命令参数和显示模块。仅排除在 Electron 子进程中执行的 `electron/main.cjs` 和 `electron/preload.cjs`，由 `tests/ui/` 的真实启动探针验证。`src/main.jsx` 由 `tests/ui/*.test.mjs` 的渲染用例覆盖。**新增 exclude 必须在覆盖率配置旁写明理由。**
- 普通 `npm test` / `npm run build` 不带覆盖率、不生成 `coverage/`；`coverage/` 已在 `.gitignore` 里。
- 实际覆盖率见最新 CI 的测试报告，阈值以 [Vite 配置](../vite.config.mjs) 为准。

## 6. 源码规范（摘要）

- `electron/` 里每个模块只做一件事，通过 IPC 暴露给渲染层；preload 只暴露必要方法，不接受渲染层传入的可执行路径/URL/argv。
- 任何会改变仓库状态的 IPC 必须走"计划 → 执行"两步并写 Command Ledger。
- 新增运行时依赖要同时更新 `package.json`、`package-lock.json`，并确认 `build.files` 允许它被打包（`tests/release/packaging-config.test.cjs` 会校验）。
- **依赖归类**：`dependencies` 只放**主进程 / preload 运行期真的 `require`** 的包（当前只有 `electron-updater` 与 `semver`）。渲染层依赖（`react`、`react-dom`、`@phosphor-icons/react` 之类由 Vite 打进 `dist/` 的包）一律放 `devDependencies`：写进 `dependencies` 只会让 electron-builder 把整包 `node_modules` 塞进安装包，而 `build.files` 里的 `!node_modules/react/**` 只是第二道保险。新增依赖前先问一句「主进程会不会 `require` 它」，不会就放 dev。

## 7. `.gitignore` 规范

必须忽略（生成物 / 本机状态，永远不提交）：

| 规则 | 说明 |
| --- | --- |
| `node_modules/`、`dist/`、`release/` | 依赖与构建产物 |
| `.tmp-*`、`*.log` | 本地调试日志（例：`npm test *> .tmp-test.log`） |
| `demo-repo/`、`output/` | 本机联调用的临时仓库与输出 |
| `.env`、`.env.*`（保留 `.env.example`） | 凭据 |
| `.vscode/`、`.idea/`、`Thumbs.db`、`Desktop.ini` | 编辑器与系统文件 |
| `.screenshots/`、`.trae-html-share-packages/` | 截图与 IDE 分享缓存 |
| `coverage/`、`.vitest/` | 测试覆盖率与缓存 |

必须提交（即使看起来像生成物）：`CHANGELOG.md`、`build/installer.nsh`、`docs/assets/readme/*`、`public/*`。

## 8. 分支、提交与 PR

- 分支：`feat/…`、`fix/…`、`chore/…`、`docs/…`、`ci/…`；合并后立即删除。
- 提交/PR 标题必须符合 Conventional Commits：`CHANGELOG.md` 按它分组，`feat!:` / `BREAKING CHANGE` 才会被标成破坏性变更。
- 一个 PR 只做一件事；文档改动与行为改动分开提交。
- 合并方式：`Rebase and merge`（保留逐条提交）或 `Squash and merge`（一个 PR 一条，标题必须是 conventional）。避免普通 merge commit：历史变非线性，且 CHANGELOG 容易重复。

## 9. 发版

版本选择、发布步骤和产物校验统一见[发布指南](releasing.md)。

## 10. 清理规范（容易忘）

| 对象 | 何时清 |
| --- | --- |
| 已合并分支（本地 + 远端） | PR 合并后立刻 |
| `git worktree` 临时目录 | 对应分支合并后 `git worktree remove` |
| 备份分支 `backup/*` | 确认对应改动已进 main 后 |
| 孤儿 tag（无 Release） | 先确认没有发布产物，再按[版本规则](releasing.md#version-policy)处理 |
| 本地 `release/`、`dist/` | 可随时删，已被忽略 |
