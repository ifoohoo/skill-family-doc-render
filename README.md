# skill-family-doc-render

面向技能族（Skill Family）与命令行工具的静态文档站渲染与只读质量检查 CLI，支持单工作区多仓库统一管理。

在线文档（GitHub Pages）：<https://ifoohoo.github.io/skill-family-doc-render-site/>

工具从当前目录读取 `public-release.json`，遍历所有声明了 `site` 字段的仓库，将 `site.dir` 下的 Markdown 源文件编译为现代三栏响应式静态网站并输出到 `site.target`。新站点采用 `format: "markdown-v2"` 与内置 `template: "modern"` 主题；已有配置中的 `markdown-v1` 与 `editorial` 会自动兼容映射到现代编译内核与三栏主题，未声明 `format` 的早期项目继续走完整 HTML 注入兼容路径。

正式写盘前，渲染器先在内存中完成版本占位符替换、静态语法着色、SVG 安全检查、解码后私有内容泄漏扫描、`.nojekyll` 生成以及可选的 `--assert-git` 索引核对；全部通过后才在目标目录同级暂存区写出 `site-baseline.json`，并通过 Foundation 固定集合接口原子替换 `site.target`。

## 核心能力

- **现代三栏响应式主题（`modern`）**：包含吸顶顶栏、版本胶囊、`⌘K / Ctrl+K` 全文搜索、单图标浅/深色切换（禁用脚本时自动跟随系统配色）、256px 分组侧栏、780px 阅读版心、220px 滚动高亮目录（`>=1920px` 宽屏外框放宽至 `1560px` 并保持 `780px` 正文行宽）、悬停浮现的 `#` 标题锚点与移动端抽屉目录，在 `320px`–`2560px` 视口下无横向溢出。
- **6 类原生文档组件**：
  1. `::: tabs sync="host"` + `::: tab <宿主名>`：全站偏好记忆的多宿主切换标签（支持 Claude Code / Codex / Kimi / WorkBuddy / Antigravity，禁用脚本时自动平铺展开）。
  2. ` ```prompt ` / `::: prompt` 与静态高亮代码块：将发给 AI 助手的对话提示词卡片（左侧靛蓝紫竖条、浅靛蓝底色与顶栏胶囊徽章）与终端命令及 JSON/YAML/JS 代码块清晰分开，内置零外部依赖语法着色与一键复制。
  3. `::: steps`：左侧带序号圆环与竖向引导线的步骤流。
  4. `::: cards` + `::: card`：响应式导览卡片网格。
  5. `::: file-tree`：带文件夹/文件图标与右侧对齐说明的目录结构树。
  6. `::: tip / info / warning / danger` 四色提示框与 `::: diagram src="assets/..."`（安全内嵌站内 SVG 或带 `sandbox="allow-scripts"` 的 Archify 交互图，支持弹窗放大与新窗口打开）。
- **`?v=<sha8>` 内容指纹防旧缓存**：输出目录保留干净固定文件名（`assets/theme.css`、`assets/site.js`、`assets/search-index.json`、`assets/mark.svg`），HTML 引用自动附加文件当前字节的 SHA-256 前 8 位摘要（`?v=<sha8>`）。只改正文时不改动 `theme.css?v=` 与 `site.js?v=`，只更新 `data-search-index?v=`；一旦升级样式或脚本，全站 `?v=` 指纹同步刷新，避免浏览器命中旧缓存。
- **简洁的 `pages.json` 页面清单**：只需声明 `site: { title, tagline?, version? }`、可选 `groups: [{ id, title }]` 与 `pages: [{ id, title, navTitle?, summary?, group? }]`，底部上下篇翻页条按数组顺序自动串联，同时兼容旧配置中的 `role` / `kind` / `order` / `inPager` 字段。

## 安装与环境要求

运行环境要求 Node.js `>=22.22.2 <23`。在官方 npm registry 确认目标版本可用后精确安装：

```sh
npm install --save-exact skill-family-doc-render@0.8.1
```

运行时精确锁定 `marked@18.0.11`、`skill-family-contracts@0.39.0` 与 `skill-family-harness-node@0.39.0`。

## 命令行用法

除 `--read-proof` 与 `--help` 外，其余命令均在包含 `public-release.json` 的工作区根目录执行：

```sh
# 查看完整命令行参数与退出码说明
npx skill-family-doc-render@0.8.1 --help

# 渲染全部声明了 site 的仓库并写盘（也可加 --root <dir> 显式指定工作区根目录）
npx skill-family-doc-render@0.8.1
npx skill-family-doc-render@0.8.1 --root /path/to/workspace

# 只读比对内存渲染结果与磁盘 site-baseline.json，不写任何文件
npx skill-family-doc-render@0.8.1 --check

# 仅对指定名称的仓库渲染或检查
npx skill-family-doc-render@0.8.1 --repo <name>

# 先检查目标渲染文件均已纳入 Git 索引跟踪，通过后再渲染（配合 --check 则全程只读）
npx skill-family-doc-render@0.8.1 --assert-git
npx skill-family-doc-render@0.8.1 --check --assert-git

# 查询或刷新受监控产品输入的覆盖快照（site-coverage-lock.json）
npx skill-family-doc-render@0.8.1 --status --repo <name>
npx skill-family-doc-render@0.8.1 --refresh-coverage --repo <name>

# 纯 Node.js 静态 HTML/CSS 版面溢出抽检（默认评估 320,390,768,1280 像素视口宽度）
npx skill-family-doc-render@0.8.1 --check-layout --repo <name>
npx skill-family-doc-render@0.8.1 --check-layout --repo <name> --viewports 320,390,768,1280

# 扫描技能指令与公开文档中的过时限制词及失效引用
npx skill-family-doc-render@0.8.1 --check-stale-limits --repo <name>

# 发布前只读综合检查（可附 --conclusion-output 新建证明 JSON）
npx skill-family-doc-render@0.8.1 --check-project --repo <name>
npx skill-family-doc-render@0.8.1 --check-project --repo <name> --conclusion-output /absolute/path/conclusion.json

# 在任意目录只读核验已保存的文档检查证明（不重新扫描项目）
npx skill-family-doc-render@0.8.1 --read-proof --proof-root /absolute/proof-root --proof relative/conclusion.json
```

### 退出码约定

- `0`：渲染或只读检查全部通过；
- `1`：检出内容、状态或安全问题（渲染基线漂移、覆盖快照缺失或落后、命中私有路径或凭据字面量、存在未跟踪渲染产物、独立公开站未以 `-site` 命名或公开 `README` 缺少完整 `pagesUrl` 链接、站点 `release.json` 与公开包 `package.json` 版本不一致、随包 `USER-GUIDE.md` 未纳入 `site.coverage.inputs`、启用 `site.coverage.checkPackageExports` 后存在未文档化的子路径导出、标题残留反引号或悬空尖括号占位、站内死链、版面溢出或过时限制词）；
- `2`：配置、输入或参数错误（缺失或违反 Schema 的 `public-release.json` / `pages.json`、残留未替换的 `@TOKEN@`、非法 Markdown 或不安全 SVG、冲突的命令行参数，或 Git 状态查询失败）。

### 常见故障排查

- 退出码为 `1` 时：按终端列出的具体检查阶段和文件路径回到源 Markdown、`pages.json` 或公开 `README` 修改（例如核对独立公开站仓名是否以 `-site` 结尾且公开 `README` 已包含完整 `pagesUrl` 地址），随后重新渲染或运行 `--refresh-coverage` 更新覆盖锁；不要手动编辑 `site.target` 下的生成 HTML，检查失败期间既有正式产物和基线会原样保留。
- 退出码为 `2` 时：核对 `public-release.json` 与 `pages.json` 是否符合公开 Schema、`@TOKEN@` 是否已在 `versionSources` 或 `tokens` 中声明，以及命令行参数组合是否合法。

## 配置文件示例：`public-release.json`

```json
{
  "owner": "your-org",
  "defaultBranch": "main",
  "license": "Apache-2.0",
  "repos": [
    {
      "name": "my-project",
      "source": "packages/my-project",
      "tagPrefix": "my-project-v",
      "site": {
        "dir": "docs/public/site",
        "target": "docs/public/rendered",
        "pages": "pages.json",
        "format": "markdown-v2",
        "template": "modern",
        "publicSiteRepo": "your-org/my-project-site",
        "pagesUrl": "https://your-org.github.io/my-project-site/",
        "coverage": {
          "lock": "site-coverage-lock.json",
          "inputs": ["package.json", "src/**", "docs/public/site/**"]
        },
        "versionSources": {
          "@COMPONENT_VERSION@": {
            "source": "package.json",
            "pointer": "/version"
          }
        }
      }
    }
  ],
  "forbiddenPublicPaths": ["public-release.json"],
  "privateLiterals": []
}
```

## Foundation 基础设施复用

- `skill-family-harness-node`：受控路径收容读取、确定性摘要计算、`writeFileAtomic` 原子写入、固定文件集原子替换与排他新建证明文件。
- `skill-family-contracts`：JSON Schema 2020-12 严格校验与 `professional-conclusion` 公共证明契约。

## 许可证

Apache-2.0

<!-- release-skill:capability:safe-first-command -->
> **安全起点：** 在官方 npm registry 确认版本可用后，可在包含 `public-release.json` 的目录运行 `npx skill-family-doc-render@0.8.1 --check-project --repo <name>`。该命令全程只读：在内存中校验渲染结果并与磁盘 `site-baseline.json` 比对，不改写目标目录、不发起网络请求、不读取凭据，且 Git 状态查询统一设置 `GIT_OPTIONAL_LOCKS=0` 以保持 `.git/index` 原字节不变。

<!-- release-skill:capability:external-write-boundary -->
> **外部写入边界：** 默认渲染仅在目标目录同级创建受控暂存目录并原子替换 `site.target`；`--refresh-coverage` 仅原子更新声明的覆盖锁文件；`--check`、`--status`、`--check-layout`、`--check-stale-limits`、`--read-proof` 与不带 `--conclusion-output` 的 `--check-project` 均不写任何文件；传入 `--conclusion-output` 时仅新建该证明文件且拒绝覆盖已有文件。CLI 不执行任何 Git 写操作或网络写入，写盘前泄漏扫描一旦命中私有字面量立即中止。
