# 仓库规范（GitGlass conventions）

本文件是**仓库内部**的工程规范，面向维护者。对外文档（README、发布说明等）仍用英文。
新增文件前先看这里：放错地方比多写一个文件更麻烦。

## 1. 根目录只放"必须被工具发现"的文件

根目录白名单（新增根目录文件需要在本文件里登记理由）：

| 路径 | 为什么必须在根目录 |
| --- | --- |
| `README.md` / `README.zh-CN.md` | GitHub 仓库首页，双语成对 |
| `CONTRIBUTING.md` | GitHub 会在新建 Issue/PR 时自动展示 |
| `LICENSE` | GitHub 许可证识别 |
| `CHANGELOG.md` | 发版脚本生成，**禁止手改**（要改措辞就改提交信息或发版前手改段落） |
| `package.json` / `package-lock.json` | npm 入口 |
| `.node-version` | CI 与本地统一 Node 版本 |
| `.gitignore` | — |
| `index.html` / `vite.config.mjs` | Vite 入口 |
| `eslint.config.mjs` | ESLint flat config；ESLint 只从当前工作目录向上找这个文件名，放别处 `eslint .` 就找不到规则 |
| `tsconfig.json` | `tsc --noEmit` 的入口。不用 `jsconfig.json`：`tsc` 默认只找 `tsconfig.json`，用 jsconfig 每次都得 `-p`，而且将来引入 `.ts` 时不用换文件名 |
| （无）版本号只写在 `package.json`，由 `npm run release` 维护 |

其他任何 `*.md` 一律进 `docs/`，不要再往根目录丢。

## 2. 目录职责

```
.github/workflows/   CI：ci.yml（PR 校验）、publish-release.yml（tag → Release）
build/               electron-builder 的 NSIS 资源（installer.nsh），名称由 electron-builder 约定，不要改
docs/                除根目录白名单外的全部文档
  architecture.md      架构与模块边界
  design.md            设计语言与交互规范
  ci-cd.md             GitHub 仓库管理员一次性配置
  releasing.md         发版流程（唯一权威）
  updates.md           应用内更新机制与验收
  conventions.md       本文件
  archive/             明确过时、但想留作历史记录的文档
  assets/readme/       仅放 README 引用的图片（有测试校验这个前缀）
electron/            主进程与 preload：一文件一职责，CommonJS（.cjs）
public/              打包进安装包的静态资源（图标、logo）
scripts/             构建/发布用脚本（.mjs），每个脚本都要有对应测试
src/                 渲染层（React），当前扁平结构；超过 ~15 个文件时再按 feature 拆分
tests/               见第 4 节
```

## 3. 文档规范

- **命名**：`docs/` 内用小写 kebab-case（`releasing.md`、`ci-cd.md`）。根目录白名单文件沿用 GitHub 约定的大写名。
- **语言**：根目录 README 必须中英成对、`<!-- section:xxx -->` 顺序一致（`tests/docs/readme-language-parity.test.cjs` 会校验）；`docs/` 面向外部读者用英文；`CONTRIBUTING.md` 与本文件面向维护者用中文。
- **单一事实来源**：发版流程只写在 `docs/releasing.md`，其他文档只能链接过去，不得复述步骤。
- **过时文档**：不要直接删掉仍在 README 里被引用的文档；先移入 `docs/archive/` 并同步改链接，确认无人引用后再删。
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

## 5. 提交前必须通过 lint / typecheck / coverage

三道门禁都在 CI 的 `Quality (test and build)` 作业里跑（`.github/workflows/ci.yml`）。本地先跑一遍，比等 CI 红一次快得多：

```powershell
npm run lint            # ESLint flat config：必须 0 error
npm run typecheck       # tsc --noEmit：必须 0 error
npm run test:coverage   # vitest run --coverage：四个百分数都要过阈值
```

| 门禁 | 配置文件 | 当前门槛 |
| --- | --- | --- |
| `npm run lint`（`lint:fix` 自动修） | `eslint.config.mjs` | **0 error**；`react-hooks/exhaustive-deps` 设为 warn，允许存在 |
| `npm run typecheck` | `tsconfig.json` | **0 error**（`strict: false`，先挡住真实类型错误） |
| `npm run test:coverage` | `vite.config.mjs` 的 `test.coverage` | statements / branches / functions / lines **各 50%** |

约定：

- **不要用 `eslint-disable` 大面积压规则。** 确需 disable 时只覆盖最小范围，并在同一行写 `-- 理由`（例：`// eslint-disable-next-line no-control-regex -- 这里就是要匹配控制字符`）。
- **不要用 `// @ts-ignore`。** 只有第三方类型边界确实无法标注时才用，且同一行写理由；优先补 JSDoc `@param` / `@returns` / `@typedef`。
- `tsc` 的 `include` 覆盖**主进程 + 已经有单测的纯逻辑模块 + `src/use-*.js` 的领域 hook**。`src/main.jsx` 与 `src/workbench-ui.jsx` 暂不纳入：JSX 类型化要先补 `@types/react` / `@types/react-dom`（见 [improvement-plan.md](improvement-plan.md)）。
- 覆盖率 `include` 是 `src/**/*.{js,jsx}` + `electron/**/*.cjs`；`exclude` 只剩 `electron/main.cjs`、`electron/preload.cjs` —— 这两个只在 Electron 子进程里运行，v8 的进程内覆盖率看不到，实际覆盖由 `tests/ui/` 的真实启动探针负责。`src/main.jsx` 在 0.6.5 拆成 hook + 展示组件后已纳入统计（由 `tests/ui/*.test.mjs` 的真渲染用例覆盖）。**新增 exclude 必须在 [improvement-plan.md](improvement-plan.md) 里写明理由。**
- 普通 `npm test` / `npm run build` 不带覆盖率、不生成 `coverage/`；`coverage/` 已在 `.gitignore` 里。
- 门槛目前是 50%（实测值见 [improvement-plan.md](improvement-plan.md) 的交付记录）。`main.jsx` 拆完后四项仍在 69% 以上，下一步可以往 70% 提；提之前先给 `workbench-ui.jsx` 里没被渲染到的那几个面板（安全计划、恢复中心、命令面板）补真渲染用例。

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

权威流程见 [releasing.md](releasing.md)。踩过的坑已经写进那边，四条必须记住：

1. **版本号只能有一处来源**：`package.json`。任何脚本/测试写死版本号都是定时炸弹。
2. **CI 上的 Electron 二进制**：`npm ci` 后必须 `npm run prepare:electron`（`pretest`/`prepack:win` 已挂好钩子），否则 `dist:win` 在 runner 上直接失败。
3. **tag 与 Release 必须一一对应**：`npm run release` 打 tag、`push --follow-tags` 触发 `publish-release.yml` 建 Release；推完后先确认 tag 出现、再确认 Release 出现。曾出现过"只有 tag 没有 Release"的孤儿版本。
4. **发布前本地跑一次** `npm run dist:win`；`verify-release` 会校验 tag/版本/5 个产物/latest.yml 的 sha512。
5. **版本号只在 `0.x` 里慢慢走**：手写 `0.6.9 → 0.6.10`，`0.7.0` 留给破坏性变更，`1.0.0` 必须手动决定。详见 [releasing.md](releasing.md#version-policy)。
6. **正式版不要标 prerelease**：GitHub 的 **Latest** 徽标与仓库侧栏 Releases 卡片只认"最新的非 prerelease release"。Beta 用带 `-` 的 tag 单独发，两种写法：路线图点名的 `v0.6.4-beta.1`，或 `--beta` 自动生成的 `-beta.<日期>.<序号>`。

## 10. 清理规范（容易忘）

| 对象 | 何时清 |
| --- | --- |
| 已合并分支（本地 + 远端） | PR 合并后立刻 |
| `git worktree` 临时目录 | 对应分支合并后 `git worktree remove` |
| 备份分支 `backup/*` | 确认对应改动已进 main 后 |
| 孤儿 tag（无 Release） | 确认无产物后 `git push origin --delete <tag>` |
| 本地 `release/`、`dist/` | 可随时删，已被忽略 |

## 11. 结构整理记录

- 文档收敛：`ARCHITECTURE.md`→`docs/architecture.md`、`DESIGN_V2.md`→`docs/design.md`、`CI_CD.md`→`docs/ci-cd.md`、`RELEASING.md`→`docs/releasing.md`、`UPDATES.md`→`docs/updates.md`；过时的 `DESIGN.md`、`QA_REPORT.md` 移入 `docs/archive/`。
- 删除死资源：`docs/assets/readme/history-review.png`（README 已不再引用）。
- 测试分层：32 个测试从平铺改为 `tests/{unit,ui,integration,release,docs}`，共用探针仍留在 `tests/support/`，路径已按第 4 节规则改写。
- 链接同步：README、README.zh-CN、CONTRIBUTING、`docs/releasing.md`、`tests/release/ci-cd-workflows.test.cjs`。
- `.gitignore` 增补 `*.log`、`.tmp-*`、`Thumbs.db`、`Desktop.ini`、`.idea/`、`*.iml`、`coverage/`、`.vitest/`。
- 工程门槛（0.6.4-beta.2）：根目录新增 `eslint.config.mjs`、`tsconfig.json`（均已登记进第 1 节白名单），`vite.config.mjs` 增加 `test.coverage`；CI 在 `npm test` 之后增加 `lint` / `typecheck` / `test:coverage` 三步，`tests/release/ci-cd-workflows.test.cjs` 同步断言。第 5 节记录了命令与阈值。
- 为过 lint 做的等价改动：`UpdateService` 的 `Object.assign(this, …)` 改为逐条属性赋值；`src/{app-updates,recent-repositories-menu,main}.jsx` 删掉 React 19 新 JSX 转换下已无用的 `import React` 与两个未使用的图标导入；`main.jsx` 命令行提示里的 U+3000 改成显式 `{"\u3000"}`。
- 渲染层拆分（0.6.5-beta.1）：`src/main.jsx` 3027 → 1441 行，拆出 `src/use-history-review.js`、`src/use-safety-plans.js`、`src/use-remote-overview.js`、`src/use-panel-resize.js` 与 `src/workbench-ui.jsx`（26 个展示组件）；`src/` 从 12 个文件变成 17 个，第 2 节的"~15 个文件时再按 feature 拆分"因此提上日程。
- 工作台改版（0.7）：新增 `src/file-labels.js`（路径展示名 + `area + path` 寻址的纯函数），验收证据见 [ui-redesign-acceptance.md](ui-redesign-acceptance.md)。真窗口验收新增 `tests/support/workbench-acceptance.cjs` + `tests/support/workbench-preload.cjs`（真实临时 Git 仓库作桥）与 `tests/ui/workbench-window.test.cjs`；截图写到 `.screenshots/ui-redesign/`（已忽略），交付用的三张另存 `docs/assets/ui-redesign/`。
- 按块暂存 PR 1（0.6.9）：新增 `electron/patch-hunks.cjs`（固定补丁参数、快照与块解析、单块补丁构造）；`RepositoryService.diff()` 改为用同一组固定参数读取并下发 `snapshot` / `hunkSupport`；按块操作只经 `hunk:apply` 一个通道，补丁由主进程构造后从 stdin 交给 `git apply`，账本用 `target` + `hunk` 补上 argv 无法表达的审计事实。边界与契约见 [architecture.md](architecture.md#diff-hunk-boundary-069)，真实 Git 验收在 `tests/integration/hunk-stage.integration.test.cjs`。
- 按块暂存 PR 2（0.6.9）：工作台在块头放「暂存此块 / 取消暂存此块」按钮（可访问名称带 `@@` 行号范围），`hunkSupport.hunks` 只下发「序号 + 范围 + 内容摘要」，块头里的函数上下文留在主进程（`diff.<driver>.xfuncname` 可能让块头带上任意文件内容），渲染层按块的顺序关联按钮；`src/main.jsx` 用序号守卫丢弃迟到的 Diff 读取。提交前总览嵌在「创建提交」区内（右栏仍两段），由新通道 `repo:staged-overview` + `parseNumstat` 提供真实统计；展开状态由 App 持有，展开时跟随每次刷新、收起后停止跟随并在重新展开时按需读取，响应另有请求序号与仓库路径守卫。账本展开条目会显示块的「目标文件 / 块范围」（补丁操作的 argv 里没有文件名）。渲染断言在 `tests/ui/hunk-staging-ui.test.mjs` 与 `tests/ui/ledger-rendering.test.mjs`，统计读取的真实 Git 验收在 `tests/integration/staged-overview.integration.test.cjs`，块头脱敏的真实 Git 验收在 `tests/integration/hunk-stage.integration.test.cjs`。

- 克隆并打开 PR 1（0.6.10）：新增 `electron/repository-cloner.cjs`（结构化地址解析、目标校验、协议固定、计划与执行、失败解释）与 `src/use-clone-repository.js` + `src/clone-repository-dialog.jsx`（「预览 → 执行」两步的对话框与领域状态）；IPC 只有 `repo:clone:choose-target` / `repo:clone:prepare` / `repo:clone:execute` 三个窄入口，命令固定为 `git -c protocol.allow=never -c protocol.<p>.allow=always clone -- <source> <name>`（`<p>` 由地址类型决定），子进程另收 `GIT_ALLOW_PROTOCOL=<p>`，工作目录是用户选择的父目录。入口在顶栏「克隆仓库」、空工作台左栏、右栏引导块与命令面板（`isBlockingContextOpen` 因此多了 `cloneOpen`）。地址里的凭据统一用 `<redacted>` 占位符覆盖预览与账本，含凭据的请求在建计划前就被拒绝。纯逻辑在 `tests/unit/repository-cloner.test.cjs`，真实 Git 验收（含 `insteadOf` 跨协议改写）在 `tests/integration/clone-repository.integration.test.cjs`，渲染断言（含迟到预览失效）在 `tests/ui/clone-repository-ui.test.mjs`，真实窗口克隆在 `tests/support/clone-window.cjs` + `tests/ui/clone-repository-window.test.cjs`。

- 远程与上游 PR 2（0.6.10）：`RepositoryService` 新增远程配置（`prepareRemoteConfig` / `executeRemoteConfig`）、远程跟踪分支检出与上游（`prepareCheckoutRemote` / `executeCheckoutRemote`、`prepareSetUpstream` / `executeSetUpstream`）、首次推送（`prepareFirstPush` / `executeFirstPush`）与 `remoteBranches()` 读取；预览时把 argv 与仓库快照按 `operationId` 记在主进程（`rememberPreview` / `takePreview`，一次有效），执行前复核仓库、分支、远程配置与远程引用，失败即本地拒绝。IPC 为 `remote:config:prepare|execute`、`remote:branch:prepare|execute`、`remote:first-push:prepare|execute` 与只读的 `remote:branches`；远程 URL 复用克隆的地址白名单与 `<redacted>` 占位符。渲染层用 `src/use-remote-overview.js` 的 `remoteTask` 单槽位承载四种任务，侧栏新增远程列表、编辑地址、远程跟踪分支的检出/设为上游与首次推送入口。真实 Git 验收在 `tests/integration/remote-upstream.integration.test.cjs`（含重复名称、凭据拒绝、过期预览、同名分支与脏工作区阻断、非快进推送被拒后上游与远端引用保持不变，以及 fetch/push 地址分离、多个 push 地址在 Beta 被阻断、同名标签与 `push.followTags`、只改凭据也会使旧计划失效、占位令牌在响应与账本里都被脱敏），渲染断言在 `tests/ui/remote-upstream-ui.test.mjs`。v0.6.10 Beta 的首次推送只支持单一 push 地址：配置多个时预览列出全部地址、说明限制并且不生成计划。远程失败输出（`fetch`/`push`/`pull`、远程配置写入与首次推送）用同一套支持编码键名的脱敏规则在写入账本前处理；配置版本与推送地址必须来自完整读取，`retainOutput: false` 也保留截断标志，截断时既不出计划也不执行。
- Stash（0.6.11 PR 1）：新增 `electron/stash-service.cjs`（`git stash list --format=…` 的结构化解析、说明与请求校验、固定 `stash push [-u] -m` / `stash apply [--index] <完整提交 ID>`、计划快照与执行复核）与 `src/use-stash.js` + `src/stash-panel.jsx`（左栏条目列表、右栏保存/应用预览）；IPC 只有 `stash:list`、`stash:save:prepare|execute`、`stash:apply:prepare|execute`，preload 方法是 `listStashes` / `prepareStashSave` / `executeStashSave` / `prepareStashApply` / `executeStashApply`。条目身份是**完整提交 ID**，`stash@{n}` 只做展示（外部增删会让序号整体移动）；带未跟踪内容的条目由 stash 提交的父提交数量识别。预览经 `rememberPreview` / `takePreview` 一次有效，执行前复核仓库、分支、说明/选项、将保存的改动清单与条目是否仍在完整列表里；面板显示真实冲突文件（`git diff --name-only --diff-filter=U -z`，Stash 应用的冲突没有 `MERGE_HEAD`），解决冲突的界面仍归合并那条线。纯逻辑在 `tests/unit/stash-service.test.cjs`，真实 Git 往返（含切分支取回、`--index`、序号移动、外部删除、切库、取消、空仓库、脏工作区与冲突）在 `tests/integration/stash.integration.test.cjs`，渲染断言在 `tests/ui/stash-ui.test.mjs`，真窗口在 `tests/support/stash-window.cjs` + `tests/ui/stash-window.test.cjs`。边界与契约见 [architecture.md](architecture.md#stash-boundary-0611-pr-1)。

- 合并与冲突 PR 2（0.6.11）：新增 `electron/merge-service.cjs`（未合并索引解析、合并状态读取、固定 argv、继续/中止/合并工具）、`src/use-merge.js` 与 `src/merge-panel.jsx`；IPC 只有 `repo:conflicts`（只读）与 `merge:prepare|execute`、`merge:continue`、`merge:abort:prepare|execute`、`merge:mergetool:prepare|execute`。执行矩阵固定为 `merge --no-edit --no-overwrite-ignore -- <完整引用>`、`commit --no-edit --cleanup=strip`、`merge --abort`、`mergetool --no-prompt -- <path>`：`--no-overwrite-ignore` 补上「工作区干净」看不见的洞（Git 默认 `--overwrite-ignore`，快进合并会静默覆盖被忽略的同名本地文件，真实 Git 回归用一对相同仓库对比证明）；`git merge --continue` 不接受任何附加参数并且会打开编辑器，所以「继续」复用 `.git/MERGE_MSG`，而 `--cleanup=strip` 是必需的（只用 `--no-edit` 会把 `# Conflicts:` 注释行写进提交说明）。「有没有冲突」只看真实索引（`git ls-files -u -z`），「是否正在合并」只看 `MERGE_HEAD`：`stash apply` 造成的索引冲突能看能解决，但不会出现「继续 / 中止」。预览仍按 `operationId` 存在主进程并一次有效，执行前复核仓库、分支、HEAD、完整引用解析出的提交与工作区状态；中止的预览另外绑定仓库、分支、HEAD 与 `MERGE_HEAD` 四项并逐项复核（两个克隆可以停在同一个合并目标上，路径是唯一区别）；拒绝走 `recordRejection`。合并工具启动前关闭 stdin（否则 Git 的两处询问会让子进程挂到超时），并给它 30 分钟的专用时限。界面入口在左栏「合并…」（本地分支下方）与命令面板，冲突视图在左栏顶部（含「继续合并 / 中止合并」），合并进行中时反馈写在冲突视图里而不是会被状态横幅盖住的瞬时通知。纯逻辑在 `tests/unit/merge-service.test.cjs`，真实 Git 验收在 `tests/integration/merge.integration.test.cjs`，渲染断言在 `tests/ui/merge-ui.test.mjs`，真窗口「合并 → 冲突 → 重启 → 继续」与「冲突后中止」在 `tests/support/merge-window.cjs` + `tests/ui/merge-window.test.cjs`。边界见 [architecture.md](architecture.md#merge-and-conflict-boundary-0611-pr-2)。
- 遴选单个提交（0.6.12+）：新增 `electron/cherry-pick-service.cjs`、`src/use-cherry-pick.js`、`src/cherry-pick-panel.jsx`、`src/cherry-pick-reason.js`；IPC 只有 `cherry-pick:prepare|execute`，preload 为 `prepareCherryPick` / `executeCherryPick`。首版只处理一个普通、非合并提交，固定命令是 `git cherry-pick --no-edit -- <完整提交 ID>`；渲染层只传完整 ID 与已预览的 `operationId`。预览拒绝合并提交、脏工作区、未合并索引、进行中的其他 Git 操作、分离 HEAD、缺失提交，以及会被覆盖的**被忽略本地文件、目录内容或符号链接**：`git cherry-pick` 不接受 `--no-overwrite-ignore`，所以先用 `git merge-tree --write-tree --merge-base <base> <HEAD> <commit>` 计算合并结果树（根提交用 `git mktree` 的空树作基线）、用 `git diff-tree <HEAD> <resultTree>` 得到**实际目标路径**（目录重命名会把 `dir/new` 映射到 `newdir/new`）；冲突结果出现源提交之外路径或 `CONFLICT (file/directory)` 时，替代路径无法可靠预测，直接保守阻止。目标路径本身用 `git check-ignore --stdin -z` 检查，目标路径已是目录时再用 `git ls-files --others --ignored --exclude-standard` 递归检查嵌套被忽略文件和链接；存在性检查用 `lstatSync` 而不是 `existsSync`，悬空符号链接算作占用，上级路径是符号链接/非目录或任一路径无法可靠读取时保守阻止。路径问题以结构化 `reasonCode`/`reasonParams` 返回，`cherry-pick-reason.js` 按当前语言完整翻译由应用生成的原因，实际路径/文件名/错误码保持原样。执行前复核仓库、分支、HEAD、提交对象、实际目标路径、目录内容与忽略文件冲突、工作区与索引，切库/切分支/HEAD 移动/新脏改动/新操作都会让计划失效并写 `recordRejection`。真实 Git 上「空提交」不是退出 0：Git 会退出 1 并留下 `CHERRY_PICK_HEAD`，服务把它归为 `empty`（`ok: false`）并提示 `git cherry-pick --skip` 或 `--abort`；冲突归为 `conflict`，保留真实索引与冲突标记，冲突面板和常驻横幅都给出 `git cherry-pick --continue` / `--abort`（全部标记已处理后冲突面板消失，横幅仍保留完整命令），重启后仍从 `state.operation` 识别。成功要求新 HEAD 的父提交正好是执行前的 HEAD；分支/状态记录、未合并索引、HEAD 或父提交读取失败/截断/格式异常时归为 `unconfirmed`，明确提示操作已执行但结果无法确认，而不是报成功或「遴选没有完成」。纯逻辑在 `tests/unit/cherry-pick-service.test.cjs` 与 `tests/unit/cherry-pick-reason.test.mjs`，真实 Git 验收在 `tests/integration/cherry-pick.integration.test.cjs`，渲染断言在 `tests/ui/cherry-pick-ui.test.mjs`。边界见 [architecture.md](architecture.md#single-commit-cherry-pick-boundary-0612)。

- 联合验收（0.6.11，两条线合并后）：`tests/support/v0611-joint-preload.cjs` 把 `StashService` 与 `MergeService` 一起接进真实窗口（生产模块，只有传输是测试本地的），`tests/support/v0611-joint-window.cjs` + `tests/ui/v0611-joint-window.test.cjs` 在一个真实仓库与真实窗口里连续走三段：①「预览并合并 → 冲突 → 重启窗口 → 恢复冲突视图 → 解决并暂存 → 继续合并」；②「预览并合并 → 冲突 → 中止合并」，核对真实 HEAD、文件与索引回到合并前；③「保存 Stash → 切到任务分支 → 应用 Stash → 冲突交给共用冲突视图 → 解决」。第③段是两条线唯一的真实接缝：Stash 应用留下的未合并索引**没有** `MERGE_HEAD`，冲突视图照样列出并解决文件、`stash` 条目仍然在列表里，但「继续合并 / 中止合并」整块不渲染。探针另有两个环境事实要注意：`app.on('window-all-closed', () => {})`（否则销毁最后一个窗口就退出应用，第二次 `loadFile` 只能拿到 `ERR_FAILED`），以及每步点击都要按真实结果重试——产品里 loading 期间的按钮是禁用的 `no-op`。
- 编辑器（0.6.12 PR 2）：`preferences-store.cjs` 新增独立 `editor` 组 `{ kind: 'system' | 'vscode' | 'idea' | 'custom', path }`，默认系统；`saveEditor` 只替换本组、原子写入，损坏组回退系统。新增 `electron/editor-service.cjs`（检测 VS Code / IDEA、校验手选程序、固定 argv、Diff 行可靠性判断与失效回退）与 `src/editor-model.js` + `src/use-editor.js`；IPC 只有 `editor:get|set|choose|open`，preload 为 `getEditor` / `setEditor` / `chooseEditorProgram` / `openInEditor`。打开矩阵固定为系统 `shell.openPath(file)`（不 spawn 打开器）、`Code.exe [--goto file:line:1]`、`idea64.exe [--line n file]`、手选程序 `[file]`，其余全部 `shell:false`；`.bat`/`.cmd` 不接收。打开前按 `realpath` 拒绝指向仓库外的符号链接 / junction，并在异步 Diff 读取后复核仓库与文件身份：切库拒绝启动，删除拒绝打开，文件变动只丢行号仍打开当前文件。只有未暂存 Diff（或该文件没有未暂存项时的暂存 Diff）且重新读取的快照与行范围都匹配时才传行号，否则只打开当前文件；行级入口不给每行加按钮：整块 Diff 一个 Tab 停点，方向键选行、Enter 打开（容器只处理 `event.target === event.currentTarget`，块头「暂存此块」按钮的 Enter 不会被抢），鼠标入口是新文件行号双击而非单击代码行；历史文件 Diff 只提供「打开当前文件」，不复用历史行号。真实 Git 验收在 `tests/integration/editor.integration.test.cjs`（Windows 上用 .NET Framework 的 csc.exe 现场编译一个只记录 argv/cwd 的受控 .exe，分别核对 custom 的文件参数、VS Code 的 `--goto`、IDEA 的 `--line` 与中文空格路径、cwd，csc 不可用时带原因跳过；另含 junction 越界），纯逻辑在 `tests/unit/editor-service.test.cjs`，设置与打开入口渲染断言在 `tests/ui/editor-settings-ui.test.mjs`，历史 Diff 入口在 `tests/ui/history-review-ui.test.mjs`。

- Diff 阅读偏好（0.6.13+）：`preferences-store.cjs` 新增独立 `diffReading` 组 `{ fontSize: 11|12|13|14|16, wrap: boolean, tabSize: 2|4|8 }`，默认 `12 / false / 8`（等于本功能之前的显示：12px、不换行、8 列 Tab），旧配置缺这一组时逐字段回退、不影响外观/语言/编辑器三组。新增 `electron/diff-reading-service.cjs`（只做读取、校验、原子提交，不经过操作门禁、不写账本）与 `src/diff-reading-model.js` + `src/use-diff-reading.js`；IPC 只有 `diff-reading:get|set`，preload 为 `getDiffReading` / `setDiffReading`，**没有**推送通道（设置对话框是唯一写入方，invoke 的返回值就是提交后的快照）。渲染层只写根节点上的 `--diff-font-size`、`--diff-tab-size` 与 `data-diff-wrap`，`src/styles.css` 在 `.diff-content` / `.diff-line code` 上消费它们，因此工作区未暂存与已暂存 Diff、历史文件 Diff、提交比较一起生效。换行只把代码列从 `max-content` 换成 `minmax(0,1fr)` 并让 `.diff-content` 不再横向滚动：每个源代码行仍是一条 `.diff-line`，行号、`data-diff-row`、块头 `rawHeader`、行选择下标 `hunkLine`、复制文本（含制表符）与编辑器行跳转都不变。`DiffContent` 的 rows 依赖界面语言，语言切换后块头与元信息文案跟着重算；键盘光标只绑定「补丁 + 文件」，语言切换保留高亮与 Enter 目标。忽略空白与语法高亮不在首版范围。首版之后补了四个缺陷：①折行时块头范围文字独占一行（原来被按行选择的操作区挤成 0 宽、竖排到 500px 高）；②首次读取成功前设置控件与恢复按钮禁用（否则会以默认值写回、覆盖已保存的换行与 Tab 宽度），读取失败同样保持锁定；③`PreferencesStore.write` 按序列化后的 UTF-8 字节数校验 64 KiB 上限（与读取同一阈值），超限抛 `PREFERENCES_TOO_LARGE`，四组服务各自给出「配置超限」提示，文件与内存都不变；④语言切换不再清掉键盘定位的行。纯逻辑在 `tests/unit/preferences-store.test.cjs` 与 `tests/unit/diff-reading-service.test.cjs`，渲染断言（含行/行号/按行选择/编辑器跳转不变、中英文、失败回滚与跨组隔离、延迟读取与读取失败锁定、语言切换保留键盘位置）在 `tests/ui/diff-reading-ui.test.mjs`，样式契约在 `tests/ui/style-contracts.test.cjs`，真窗口 1024×680 中英文排版、复制内容、两段按行选择下的块头范围宽度与按钮可点、键盘位置跨语言、以及「重新加载后恢复」在 `tests/support/diff-reading-window.cjs` + `tests/ui/diff-reading-window.test.cjs`。边界见 [architecture.md](architecture.md#diff-reading-preference-boundary-0613)。

### 待办（需要单独 PR）

- `src/` 现在 17 个文件仍是扁平结构（0.6.5 拆出 4 个 hook + 1 个展示组件模块）：下一步可按 `src/features/<area>/` 归位（history / safety / remote / workspace）。
- ✅ logo 去重已落地（2026-11-20）：README 的 logo `<img>` 改指 `public/logo.svg`，`docs/assets/readme/logo.svg` 删除，`readme-language-parity` 的断言覆盖 `<img>` 标签并放行 `public/` 前缀；`public/logo-mono.svg`（全仓库零引用，暗色模式未排期）一并删除，需要时从 git 历史找回。
