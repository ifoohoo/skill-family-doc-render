# 变更日志

## 0.9.1 - 2026-12-13

- **Windows 路径分隔符统一归一化**：修复 `render-public-site.mjs`（`listTargetFiles`、`assertGitTracked` 及收容/重叠判定）与 `layout-overflow.mjs`（`cssRel`）在 Windows 上使用原生反斜杠导致 `--check` 误报 `assets\mark.svg` 漂移的问题。
- **Windows 单仓根目录 `source: "."` 兼容**：修复 `repoSourceRoot` 在 `win32` 下先调用 `classifyPathInput(".")` 导致 `--check-layout` / `--check-project` 误拒根目录仓库的问题，已在真实 Windows 11 虚拟机回归验证通过。
- **配置同步脚本缩进兼容**：`scripts/check-public-config-sync.mjs` 兼容 `release-skill` 序列化后的 YAML 缩进格式。

## 0.9.0 - 2026-12-12

- **工作台知识站三文档单一事实源（`DOC3` / `REQ-DOCS-002`）**：新增 `readme-toc-sync.mjs` 与工作台单受众首屏校验，统一 README、手册目录与在线知识站导航口径，自动拦截孤立入口与双头维护。
- **低认知负荷视觉灯箱与版面深度自检**：升级 `modern` 主题原生灯箱（`site.js` / `theme.css`）与 `layout-overflow.mjs` 视觉负荷静态检查，支持架构图与高密度配图无损缩放查阅，防止多视口溢出与遮挡。
- **独立专家评审门禁（`check-expert-review-gate.mjs`）**：接入多席位独立专家审阅收据核验脚本并同步更新 `skill-family-docs-build-site` / `skill-family-docs-check-site` 五宿主技能与适配器副本。

## 0.8.1 - 2026-12-06

- **同源 SVG 内联与手动深浅主题同步**：`::: diagram` 引用同源 `.svg` 时默认内联渲染，自动隔离局部 `id` 与 CSS 作用域，并将 `@media (prefers-color-scheme: dark)` 同步编译至 `html[data-theme="dark"]` 与系统默认回退规则，彻底消除手动切换浅/深色主题时架构图文字隐身的问题（放大预览弹窗同步克隆内联 SVG）。
- **正文机械合同新增未闭合加粗泄漏拦截**：`--check-project` 在正文、列表、表格单元格与标题中检测中文标点紧贴 `**` 导致的未解析加粗标记泄漏（自动放行 `code` / `pre` / `kbd` 内星号）。
- **现代文档主题细节精修**：修复深色模式下多宿主页签选中态层次反转与深色提示框正文高饱和绿字刺眼问题；为宽表格补充纯 CSS 横向滚动渐变提示与短列防孤字保护；微调 2560px 超宽屏侧栏观感、非交互面包屑色值及移动抽屉版本徽章。

## 0.8.0

### 新增机制与质量门禁

- **站点发布版本源同版强校验（`--check-project`）**：当 `site.versionSources` 同时绑定独立站点版本文件（`release.json#/version`）与公开包 `package.json#/version` 时，自动拦截版本号不一致（退出码 `1`），防止文档站发布版本滞后于主包版本。
- **随包 `USER-GUIDE.md` 覆盖闭环校验**：当 `site.versionSources` 绑定的公开包目录内附带 `USER-GUIDE.md` 时，`--check-project` 自动核验其已纳入 `site.coverage.inputs`，防止操作手册大幅演进却绕过文档站覆盖检查。
- **公开子路径导出覆盖开关（`site.coverage.checkPackageExports`）**：在 `public-release.schema.json` 新增可选布尔项 `checkPackageExports`，启用后自动核对公开包 `package.json#exports` 中的全部子路径导出均已在站点正文出现，缺项时直接拦截（退出码 `1`）。

## 0.7.2

### 变更

- 随 `skill-family-docs` 插件及公开文档站联合升版至 `0.7.2`，更新 `README.md` 中的安装与命令行版本示例，并补充工作区制品画像与中文表达方法绑定。渲染器运行时行为、命令行参数、模板资源与依赖版本保持不变。

## 0.7.1

### 变更

- 随 `skill-family-docs` 插件及公开文档站联合升版至 `0.7.1`，重做 `README.md` 与站点参考说明中的中文表达，将安装与命令行示例对齐至 `0.7.1`。渲染器运行时行为、命令行参数、模板资源与依赖版本保持不变。

## 0.7.0

### 重大更新与新设计系统

- **现代 Markdown 编译内核（`markdown-v2`）**：基于 `marked@18.0.11` 重构编译链路，解除多级嵌套列表、任务列表、普通引用块、水平分隔线、引用式链接与页面首段起手限制；向后兼容映射存量 `markdown-v1` 与 `editorial` 配置，保留旧 HTML 注入兼容路径不变。
- **6 大 AI 技能族原生组件**：内置全站偏好记忆的多宿主切换 `::: tabs sync="host"`、AI 提示词卡片 vs 零依赖静态语法着色代码块、序号步骤流 `::: steps`、导览卡片网格 `::: cards`、目录树 `::: file-tree`、四色语义提示框与安全图表内嵌 `::: diagram`（支持安全 SVG 与沙箱化 Archify 交互图）。
- **现代三栏响应式模板（`modern`）**：毛玻璃吸顶顶栏、版本胶囊、`⌘K / Ctrl+K` 即时全文搜索、单图标浅/深色主题切换（无 JS 自动跟随系统）、`IntersectionObserver` 实时滚动大纲与无障碍抽屉导航，全视口零横向溢出。
- **确定性 `?v=<sha8>` 内容指纹防旧缓存**：磁盘保留干净固定文件名（`assets/theme.css`、`assets/site.js`、`assets/search-index.json`、`assets/mark.svg`），HTML 引用与 `data-search-index` 自动注入真实字节 SHA-256 前 8 位指纹，改文档不改样式/脚本指纹，改样式/脚本立即穿透浏览器与 CDN 缓存。
- **弹性 `pages.json`**：支持简洁声明 `site: { title, tagline?, version? }`、`groups` 与 `pages`，不再强制填写 `role` / `kind` / `inPager` 枚举槽位；已有 `pages.json` 继续兼容。

## 0.6.8

- 随 Docs 插件及站点联合发版。本轮主要调整是外置中文表达方法及文档接入，渲染器没有新增业务特性。

## 0.6.7 - 2026-10-19

- 与 `skill-family-docs` 及公开站点本地候选版本 0.6.7 保持一致。渲染器业务实现、公开 API、命令行参数、模板及运行依赖均未发生变更。
- 本条记录针对源码变更；正式发布、Hub 登记及宿主加载的更新以各自实际记录为准。在本次只读查询中，官方 npm 的 `skill-family-doc-render` latest 仍为 0.6.6，三个单元的 `v0.6.7` 标签均未观测到。

## 0.6.6 - 2026-10-18

- 修复在文件内容未变但文件元数据（stat/inode）变化时，覆盖状态查询误触发Git索引刷新或误报变更的问题；`--status`与`--check-project`在Git查询中保持索引原字节，正确区分内容变化。
- 扩展既有覆盖测试，覆盖文件替换（内容相同）、空格路径及重命名场景。
- README澄清：`--assert-git`验证产物是否被Git索引跟踪；`--status`/`--check-project`在覆盖路径时读取Git历史、索引与工作区状态。
- 公开刷新页说明如何获取宿主只读预览地址、本地失败恢复不进入发布准备流程，以及纯渲染与完整内容任务的完成结论差异。
- 与`skill-family-docs`和公开站点本地候选版本0.6.6对齐，依赖项、CLI参数与模板保持不变。
- 本条记录源码变更；正式发布、Hub 登记和宿主加载各以对应的实际记录为准。

## 0.6.5 - 2026-10-17

### 变更

- 与 `skill-family-docs` 和公开站点的联合发布目标对齐为 0.6.5，README 的当前源版本与精确命令示例同步更新。
- 运行依赖 `skill-family-contracts` 和 `skill-family-harness-node` 从 0.22.0 精确升级至 0.26.0，`marked` 保持 18.0.11。渲染器业务实现、公开 API、命令行参数及模板未修改。

### 说明

- 本条记录源码变更；正式发布、Hub 登记和宿主加载各以对应的实际记录为准。既有版本和历史验证记录保留。

## 0.6.4 - 2026-10-14

### 变更

- 按原联合发布合同，与 `skill-family-docs` 和公开站点对齐为 0.6.4。本版渲染器业务实现、公开 API、命令行参数、模板和运行依赖均未改变。

### 说明

- 0.6.4 目前为本地候选版本，尚未正式发布。本次配套修复仅涉及 Docs 插件 Codex、Kimi 的界面作者字段。正式发布、Hub 登记及宿主更新仍需后续流程确认。

## 0.6.3 - 2026-10-14

### 变更

- 按本仓联合发布合同，`skill-family-doc-render` 与 `skill-family-docs`、公开站点对齐为 0.6.3。渲染器 README 里指向当前源版本的安装和 `npx` 示例改为 0.6.3；已发布的 0.4.5，以及「不重新发布 0.6.0」，保持原句。渲染器的公开 API、命令行参数、输入合同、模板和业务实现均未改变，运行依赖仍精确锁定原版本。Foundation 0.22.0 钉扎不变。
- 本版没有渲染器行为变化。随本版发布的既有提交已在版本对齐前进入当前 HEAD：`bd0b6dc` 为 `skill-family-docs` 的 `package.json` 补上作者广州市风荷科技有限公司，四份插件清单的作者与描述改为与该包一致，并已用原 `--refresh-coverage` 入口刷新 `site-coverage-lock.json`。`cb64890` 在发布配置中补齐 `skill-family-docs` 的 `localHostUpdate` 宿主接线。本窗不重复刷新覆盖锁。

### 说明

- 本地源包版本为 0.6.3 候选，不代表已经正式发布。安装或使用 `npx` 前，先在官方 npm 确认 `skill-family-doc-render@0.6.3` 可用。已发布的 0.6.2 保留，不覆盖该版本。

## 0.6.2 - 2026-10-13

### 变更

- 按本仓联合发布合同，`skill-family-doc-render` 与 `skill-family-docs`、公开站点对齐为 0.6.2。渲染器 README 里指向当前源版本的安装和 `npx` 示例改为 0.6.2；已发布的 0.4.5，以及「不重新发布 0.6.0」，保持原句。渲染器的公开 API、命令行参数、输入合同、模板和业务实现均未改变，运行依赖仍精确锁定原版本。Foundation 0.22.0 钉扎不变。
- 本版没有渲染器行为变化。相对 0.6.1 的说明修正是：`skill-family-docs-help` 的源文件与四份 adapter，以及 `packages/skill-family-docs/README.md`、仓库根 `README.md`，把过期能力状态句改为「主流程替换已随 0.6.1 正式发布并分发。」这些正文已在版本对齐前进入当前 HEAD。当时覆盖输入变化后，`site-coverage-lock.json` 已由原 `--refresh-coverage` 入口刷新。

### 说明

- 本地源包版本为 0.6.2 候选，不代表已经正式发布。安装或使用 `npx` 前，先在官方 npm 确认 `skill-family-doc-render@0.6.2` 可用。已发布的 0.6.1 保留，不覆盖该版本。

## 0.6.1 - 2026-10-12

### 变更

- 按本仓联合发布合同，`skill-family-doc-render` 与 `skill-family-docs`、公开站点对齐为 0.6.1。渲染器的公开 API、命令行参数、输入合同、模板和业务实现均未改变，运行依赖仍精确锁定原版本。Foundation 0.22.0 钉扎不变。

### 说明

- 本地源包版本为 0.6.1 候选，不代表已经正式发布。安装或使用 `npx` 前，先在官方 npm 确认 `skill-family-doc-render@0.6.1` 可用。已发布的 0.6.0 保留，不覆盖该版本。

## 0.6.0 - 2026-10-11

### 变更

- 与 `skill-family-docs` 和公开站点的 0.6.0 联合发布对齐版本。
- `editorial` 模板调整阅读与交互样式，包内单测同步。

### 说明

- 安装或 `npx` 前，先在官方 npm 确认 `skill-family-doc-render@0.6.0` 可用。本源版本不等于已发布或可安装版本。

## 0.5.0 - 2026-09-28

### 新增

- `--check-project` 可以附带 `--conclusion-output <绝对路径>`。机械检查结束后，CLI 排他创建一份共同证明，不覆盖已有文件，也不改站点。
- 新增 `--read-proof --proof-root <root> --proof <相对路径>`。它读取一份本族旧证明并打印 JSON，不重新扫描目标，也不要求网站配置。该模式与 `--check-project` 互斥。

### 变更

- 渲染器、文档插件和公开站点的本地源版本对齐为 0.5.0，作为计划中的联合发布目标。安装或 `npx` 前，先在官方 npm 确认 `skill-family-doc-render@0.5.0` 可用。
- 已发布的 0.4.5 没有 `--conclusion-output` 和 `--read-proof`。本版出证和读证示例使用精确的 `npx skill-family-doc-render@0.5.0`。

### 说明

- 当前源码的出证和读证已在本地候选上验证。可引用的记录仍是当时的直接 CLI 与四场 Codex 代表场景，覆盖限制保持原记录。负向场景只说明当时如实停止。
- 旧证明只记录原目标当时的结论。机械检查通过只说明机械范围，链接通过不代替中文语义审阅。记载未通过、未完成或未能开展检查的证明，结论保持为未通过。
- 0.5.0 的发布、Hub 登记和四个宿主的新回复验收，以各自的官方记录为准。历史五类宿主的入口调用仍限于当时范围。

## 0.4.5 - 2026-09-10

### 变更

- 与 `skill-family-docs` 和公开站点的 0.4.5 联合发布对齐版本。渲染器的公开 API、命令行参数与输入合同均没有变化；相同内容输入仍生成相同的站点字节。

## 0.4.4 - 2026-09-10

### 修复

- 修复 `--check --assert-git` 组合调用提前返回的问题。组合命令现在依次检查渲染一致性与 Git 索引跟踪状态，全程不改目标目录、基线或索引。
- Git 查询失败继续返回工具错误 2；渲染漂移或输出未跟踪返回状态错误 1。单独使用 `--assert-git` 成功后仍按既有合同执行渲染。
- 帮助和错误文本把 Git 断言准确表述为“已被索引跟踪”，不再误写成“已提交”或“已发布”。

### 变更

- 将 Foundation 运行依赖精确升级到 0.19.3，继续复用原有路径收容、摘要、原子写和固定文件集发布接口。

## 0.4.1 - 2026-09-07

### 变更

- 与 `skill-family-docs` 和公开站点的 0.4.1 联合发布对齐版本。渲染器的公开 API、
  命令行参数与输入合同均没有变化；相同内容输入仍生成相同的站点字节。

## 0.4.0 - 2026-09-07

### 新增

- 增加显式成对的 `site.format: markdown-v1` 与 `site.template: editorial`。受限 Markdown
  由精确依赖 `marked@18.0.11` 分词，再经过本包的结构、链接和锚点校验；包内模板生成
  完整 HTML、分组目录、静态搜索、交互与首尾不循环的教程翻页。
- 增加包内 `editorial` 模板的 CSS、JavaScript 和 SVG 图标。新模式不读取项目自有主题
  CSS 或 JavaScript，同一冻结输入会产生确定的页面及资源字节。
- 增加站内 SVG 主动内容检查。脚本、事件属性、`foreignObject`、DTD/实体声明，以及
  外部或 data 资源会在输出替换前被拒绝；SVG 不内联。
- 增加只读的 `--check-project --repo <name>`，依次检查输入与公开安全、Markdown 机械
  合同、覆盖状态、渲染与基线、内部链接和资源，并在失败时输出可复制的恢复提示。

### 安全与兼容

- `site.format` 与 `site.template` 同时缺省时继续使用完整 HTML 注入。该路径只供既有
  消费者兼容，不获得新主题；新建站点使用 `markdown-v1` 与 `editorial`。
- `--check-project` 必须与单个 `--repo` 一起使用，不与其他模式组合。全程只读；状态
  问题返回 1，输入或工具问题返回 2。

## 0.3.0 - 2026-09-07

### 新增

- 增加 `site.coverage` 和最小 `site-coverage-lock.json`，记录已审阅产品输入的文件摘要、
  聚合摘要，以及启用 artifact-graph 时的版本锁摘要。
- 增加只读的 `--status --repo <name>` 和只更新覆盖快照的
  `--refresh-coverage --repo <name>`。状态命令会报告覆盖提交、当前摘要、变化文件、
  权威版本值和建议执行的 Git diff 命令。
- 状态命令从 `repo.source` 发现所属 Git 仓库。目标位于外层工作区中的独立内层仓库时，
  覆盖提交、变化路径和 diff 建议只使用内层仓库历史。
- 增加 `site.versionSources`。渲染器从收容于 `repo.source` 的 JSON 文件和 JSON Pointer
  读取版本值，版本源文件自动加入覆盖输入。

### 安全与兼容

- 覆盖输入拒绝绝对路径、越界路径、空匹配和符号链接逃逸；覆盖锁始终排除自身，
  避免形成摘要循环。
- 保留现有静态 token 和按仓库名派生版本 token 的兼容行为；同名
  `site.versionSources` 取值优先。

## 0.2.1 - 2026-09-06

### 变更

- 生成的主导航带有可访问名称，并用 `aria-current="page"` 标出当前页。
- 教程翻页导航带有可访问名称；不参加翻页链的页面不再生成空导航元素。

## 0.2.0 - 2026-09-05

发布坐标：tag `skill-family-doc-render-v0.2.0`。

### 不兼容变更

- `site-baseline.json` 基线格式升级：新增必填字段 `digests`（渲染产物逐文件
  sha256）。`--check` 由「磁盘 docs/ 与基线比对」改为三重比对：内存渲染产物
  逐文件摘要对 `digests`、磁盘实际文件清单对 `files` 集合、磁盘树摘要对
  `sha256`。0.1.x 旧格式基线（无 `digests`）会被新 schema 拒绝（exit 2）；
  升级后必须重渲一次（`npx skill-family-doc-render@0.2.0`）更新基线。
- 退出码语义统一：exit 1 归漂移/泄漏类（`--check` 漂移、泄漏扫描命中、
  `--assert-git` 缺文件、基线缺失/损坏）；exit 2 归配置类（配置缺失或非法、
  JSON 解析失败、`@TOKEN@` 占位符残留、`--repo` 误用）。0.1.x 中泄漏失败与
  配置失败同为 exit 1，且 JSON 解析失败会以裸异常漏出。
- `--repo` 后缺有效值现在直接报错 exit 2；0.1.1 会静默当作「渲染全部」。

### 新增

- `pages.json` 走 JSON Schema（`schemas/pages.schema.json`）：缺 `pages` 字段
  或非法 JSON 由裸 TypeError 变为 fail-fast exit 2。
- `--check` 能抓到「源改未重渲」与「渲染器回归」两类漂移（0.1.x 只能抓
  产物被手改）。

### 变更

- 泄漏扫描覆盖 assets（`.html`/`.css`/`.js`/`.svg`）写盘前扫描；多趟解码
  防绕过（HTML 实体双趟、JS 反转义、URL 百分号解码），字面量大小写不敏感。
  默认字面量与正则一字未动；扩展仍只经 `forbiddenPublicPaths` /
  `privateLiterals` 配置追加。
- 未替换的 `@TOKEN@` 占位符残留 fail-fast（exit 2），列出 token 与所在文件。
- 写盘前预检：在 target 的 canonical parent 内创建 sibling staging，全部产物经 Foundation
  `writeFileAtomic` 写入。渲染、扫描、基线计算和 `--assert-git` 预检全部成功后才发布：
  target 已存在时用 `replaceFixedSetAtomic` 单次交换，成功后旧 target 位于
  `displacedTargetPath`，仅清理该路径；target 不存在时先用
  `createFixedSetPublicationManifest` 生成清单，再用 `publishFixedSet` 发布。预检或未提交
  失败时清理 staging，既有 target 保持不变；交换成功后的旧 target 清理失败不回滚已完成的发布。
- 多仓遍历失败隔离：逐仓收集结果，单仓失败不中断其他仓，末尾汇总并非零退出。
- `package.json` 缺失或缺 `version` 时输出醒目 WARNING 并回退 0.0.0
  （0.1.x 静默回退）；`package.json` 非法 JSON 为 fail-fast exit 2。
- `--assert-git` 在写盘前检查，期望清单从实际渲染产物派生，不再写死文件名；改用
  `execFileSync` 数组参数，消除 shell 注入面。
- Foundation 依赖统一精确锁定到 0.18.0：`skill-family-harness-node`、
  `skill-family-contracts` 与工作区使用的 `skill-family-engineering-kit` 均须从官方
  npm registry 安装并复核；不接受 `latest`、本地工作树、候选 tarball 或浮动版本。

## 0.1.1 - 2026-08-12

### 变更

- 自 0.1.0 以来：CLI 新增 `--help` 输出与 README 最小示例（`34c8bfd`）；
  引入 release-skill 发布配置与 README 合同标记（`d194801`）。
- 版本号随技能族 codebuddy 市场分发路径调整统一抬升，渲染器实现本身无行为变化。

发布坐标：tag `skill-family-doc-render-v0.1.1`（公开仓 commit `8b9c3d67`）。

## 0.1.0 - 2026-08-12

### 新增

- 初始版本：配置驱动的 GitHub Pages 知识站渲染器。读取工作区根
  `public-release.json`，遍历带 `site` 字段的 repo 渲染到各自 target；
  nav / pager / footer 注入、版本占位符替换、assets 拷贝、`.nojekyll` 与
  `site-baseline.json` 树基线、`--check` 漂移检测、`--repo` 单仓选择、
  写盘前内容级泄漏扫描。
