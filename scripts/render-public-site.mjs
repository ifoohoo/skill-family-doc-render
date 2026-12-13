// SPDX-License-Identifier: Apache-2.0
// @feature DOC1 @scenario S-01 S-02 S-03
// @feature DOC2 @scenario S-04 S-05
// @feature DOC3 @scenario S-06 S-07
// 通用 GitHub Pages 知识站渲染器（配置驱动，多仓库）。
// 遍历 public-release.json 中所有带 site 字段的 repo，渲染各自站点源到目标目录。
// format 缺省时兼容完整 HTML 注入；显式 markdown-v1 + editorial 时，将受限 Markdown
// 编译为语义块并交给包内统一模板。两条路径共用扫描、基线和原子发布。
// 写盘前对所有产物（页面 + assets）做内容级泄漏扫描（解码后再匹配，防 HTML 实体 /
// JS 反转义 / URL 百分号编码绕过），并 fail-fast 检查未替换的 @TOKEN@ 占位符残留。
//
// 写盘事务化：在 target canonical parent 下创建 sibling staging，全部产物先写入其中，
// 使用 writeFileAtomic；目标不存在时走 createFixedSetPublicationManifest + publishFixedSet，
// 目标存在时走 replaceFixedSetAtomic。提交前失败清理 staging；提交后或状态不确定时保留现场。
// --check 为只读：对内存渲染产物逐文件算 sha256（harness digestBytes）与基线逐文件比对，
// 并把磁盘 target 实际文件清单与 baseline.files 做集合比对，不写任何字节。
//
// harness 化：所有配置 / 源文件读取经 readFileContained，staging 的相对输出经
// writeFileAtomic 收容并原子写入（见 skill-family-harness-node）；树基线摘要用
// computeResourceClosure，逐文件摘要用 digestBytes。
// 配置、pages.json、渲染基线与覆盖快照先经 skill-family-contracts validateDocument
// （JSON Schema 2020-12，strict 策略）校验，校验失败 fail-fast。
//
// 错误分类（退出码语义）：
//   exit 1 — 漂移类：--check 检出漂移、覆盖快照缺失或落后、泄漏扫描命中、
//            --assert-git 检出未跟踪文件、渲染基线缺失 / 基线 JSON 损坏；
//   exit 2 — 配置或工具类：配置 / JSON / 覆盖输入非法、Git 调用失败、
//            @TOKEN@ 占位符残留、markdown-v1/SVG 输入非法、--repo 参数无效；
//   其余意外异常（HarnessError 等）原样抛出，CLI 归为 exit 1。
//   可预期失败统一封装为 RenderError 携带 exitCode。
import { existsSync, readFileSync } from 'node:fs';
import { readFile, readdir, rm, mkdtemp, realpath, stat, glob } from 'node:fs/promises';
import { resolve, relative, extname, join, dirname, basename, posix, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  resolveContained,
  classifyPathInput,
  readFileContained,
  digestBytes,
  computeResourceClosure,
  writeFileAtomic,
  createFixedSetPublicationManifest,
  publishFixedSet,
  replaceFixedSetAtomic,
} from 'skill-family-harness-node';
import { validateDocument } from 'skill-family-contracts';
import { scanLeak, LeakScanError } from './lib/leak-scan.mjs';
import { compileMarkdown, replaceMarkdownTokens } from './lib/markdown-compiler.mjs';
import { assertSafeSvg } from './lib/svg-safety.mjs';
import { checkRenderedLinks } from './lib/rendered-links.mjs';
import {
  checkLayoutOverflow,
  formatLayoutOverflowReport,
  parseViewportList,
} from './lib/layout-overflow.mjs';
import {
  checkStaleRestrictions,
  formatStaleRestrictionsReport,
} from './lib/stale-restrictions.mjs';
import {
  ReadmeTocError,
  inspectReadmeTocSync,
  syncReadmeTocFile,
} from './lib/readme-toc-sync.mjs';
import { renderModernSite } from '../templates/modern/index.mjs';
import {
  CHECK_STAGE_IDS,
  ProofError,
  buildDocsConclusion,
  conclusionEntryForRepo,
  mapScanToOutcome,
  readProfessionalProof,
  readProofExitCode,
  writeProfessionalConclusion,
} from './professional-conclusion.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// 包内 schema（渲染器自身资源，不属于工作区文件，直接读取）
const publicReleaseSchema = JSON.parse(
  readFileSync(join(__dirname, '..', 'schemas', 'public-release.schema.json'), 'utf8'),
);
const siteBaselineSchema = JSON.parse(
  readFileSync(join(__dirname, '..', 'schemas', 'site-baseline.schema.json'), 'utf8'),
);
const siteCoverageLockSchema = JSON.parse(
  readFileSync(join(__dirname, '..', 'schemas', 'site-coverage-lock.schema.json'), 'utf8'),
);
const pagesSchema = JSON.parse(
  readFileSync(join(__dirname, '..', 'schemas', 'pages.schema.json'), 'utf8'),
);

// 可预期失败（配置缺失、校验失败、check 漂移、泄漏命中等）以此类型抛出，携带退出码。
export class RenderError extends Error {
  constructor(message, exitCode = 2, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.exitCode = exitCode;
  }
}

function assertValid(doc, schema, label) {
  const { valid, errors } = validateDocument(doc, { schema, dialect: '2020-12', policy: 'strict' });
  if (!valid) {
    const detail = errors.map((e) => `${e.instancePath || '(root)'}: ${e.message}`).join('; ');
    throw new RenderError(`[render-public-site] ${label} 校验失败: ${detail}`, 2);
  }
}

// JSON 解析失败属于配置类错误：包装为 RenderError(exit 2)，其余异常原样抛出。
async function readJsonContained(root, rel, label, name) {
  try {
    return JSON.parse(await readFileContained(root, rel, { encoding: 'utf8' }));
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new RenderError(`[render-public-site] ${name}: ${label} JSON 解析失败: ${err.message}`, 2);
    }
    throw err;
  }
}

function tokenName(name) {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

async function pkgVersion(root, source, name) {
  const pkgRel = join(source, 'package.json');
  const fallback = (why) => {
    console.warn(
      `[render-public-site] WARNING: ${name}: ${why}，版本回退 0.0.0（将烤进产物与基线，请确认是否有意为之）`,
    );
    return '0.0.0';
  };
  if (!existsSync(resolve(root, pkgRel))) {
    return fallback(`未找到 ${pkgRel}`);
  }
  const doc = await readJsonContained(root, pkgRel, 'package.json', name);
  if (!doc || typeof doc.version !== 'string' || !doc.version) {
    return fallback(`${pkgRel} 缺少有效 version 字段`);
  }
  return doc.version;
}

function configError(name, message, cause) {
  return new RenderError(`[render-public-site] ${name}: ${message}`, 2, cause);
}

async function repoSourceRoot(root, repo) {
  if (repo.source === '.') return root;
  const classification = classifyPathInput(repo.source);
  if (!classification.ok) {
    throw configError(repo.name, `repo.source 非法 (${classification.kind}): ${repo.source}`);
  }
  if (resolve(root, repo.source) === root) return root;
  try {
    return await resolveContained(root, repo.source);
  } catch (cause) {
    throw configError(repo.name, `repo.source 未收容于工作区: ${repo.source}`, cause);
  }
}

async function containedOrConfig(root, relPath, repoName, fieldPath) {
  try {
    return await resolveContained(root, relPath);
  } catch (cause) {
    throw configError(repoName, `${fieldPath} 必须是收容于 repo.source 的相对路径: ${relPath}`, cause);
  }
}

function jsonPointerValue(document, pointer, repoName, fieldPath) {
  const segments = pointer.slice(1).split('/').map((segment) => {
    if (/~(?:[^01]|$)/.test(segment)) {
      throw configError(repoName, `${fieldPath} 不是有效 JSON Pointer: ${pointer}`);
    }
    return segment.replaceAll('~1', '/').replaceAll('~0', '~');
  });
  let value = document;
  for (const segment of segments) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, segment)) {
      throw configError(repoName, `${fieldPath} 指向的字段不存在: ${pointer}`);
    }
    value = value[segment];
  }
  if (!['string', 'number', 'boolean'].includes(typeof value)) {
    throw configError(repoName, `${fieldPath} 必须指向 string、number 或 boolean: ${pointer}`);
  }
  return value;
}

async function loadVersionSources(sourceRoot, repo) {
  const definitions = repo.site.versionSources || {};
  const cache = new Map();
  const tokens = {};
  const values = [];
  const paths = new Set();
  for (const [token, definition] of Object.entries(definitions)) {
    const fieldPath = `site.versionSources.${token}`;
    const sourceAbs = await containedOrConfig(sourceRoot, definition.source, repo.name, `${fieldPath}.source`);
    let sourceStats;
    try {
      sourceStats = await stat(sourceAbs);
    } catch (cause) {
      throw configError(repo.name, `${fieldPath}.source 不可读取: ${definition.source}`, cause);
    }
    if (!sourceStats.isFile()) {
      throw configError(repo.name, `${fieldPath}.source 必须指向 JSON 文件: ${definition.source}`);
    }
    let document = cache.get(definition.source);
    if (document === undefined) {
      try {
        document = JSON.parse(await readFileContained(sourceRoot, definition.source, { encoding: 'utf8' }));
      } catch (cause) {
        if (cause instanceof SyntaxError) {
          throw configError(repo.name, `${fieldPath}.source JSON 解析失败: ${definition.source}: ${cause.message}`, cause);
        }
        throw configError(repo.name, `${fieldPath}.source 读取失败: ${definition.source}`, cause);
      }
      cache.set(definition.source, document);
    }
    const rawValue = jsonPointerValue(document, definition.pointer, repo.name, `${fieldPath}.pointer`);
    const renderedValue = `${definition.prefix || ''}${rawValue}${definition.suffix || ''}`;
    tokens[token] = renderedValue;
    values.push({ token, source: definition.source, pointer: definition.pointer, value: rawValue, renderedValue });
    paths.add(posix.normalize(definition.source.replaceAll('\\', '/')));
  }
  return { tokens, values, paths: [...paths].sort() };
}

async function artifactGraphLockDigest(sourceRoot, repo) {
  const configPath = 'artifact-graph.config.yaml';
  const lockPath = 'artifacts/traceability-version-lock.json';
  const configAbs = await containedOrConfig(sourceRoot, configPath, repo.name, 'artifact-graph config');
  if (!existsSync(configAbs)) return undefined;
  const lockAbs = await containedOrConfig(sourceRoot, lockPath, repo.name, 'artifact-graph version lock');
  if (!existsSync(lockAbs)) {
    throw configError(repo.name, `已启用 artifact-graph，但未找到 ${lockPath}`);
  }
  try {
    return digestBytes(await readFileContained(sourceRoot, lockPath));
  } catch (cause) {
    throw configError(repo.name, `${lockPath} 读取失败`, cause);
  }
}

async function computeCoverageSnapshot(sourceRoot, repo) {
  const coverage = repo.site.coverage;
  if (!coverage) throw configError(repo.name, 'site.coverage 未配置');
  const lockPath = posix.normalize(coverage.lock.replaceAll('\\', '/'));
  await containedOrConfig(sourceRoot, coverage.lock, repo.name, 'site.coverage.lock');
  const versionSources = await loadVersionSources(sourceRoot, repo);
  if (versionSources.paths.includes(lockPath)) {
    throw configError(repo.name, 'site.coverage.lock 不能同时作为版本源');
  }

  const files = new Set();
  for (const [index, pattern] of coverage.inputs.entries()) {
    const fieldPath = `site.coverage.inputs[${index}]`;
    if (pattern.split('/').includes('..')) {
      throw configError(repo.name, `${fieldPath} 不能包含 .. 路径段: ${pattern}`);
    }
    // 首版只接受 * / **，避免 brace、extglob 或字符类先展开再越过收容检查。
    if (/[?\[\]{}()!]/.test(pattern)) {
      throw configError(repo.name, `${fieldPath} 只支持 * 与 ** 通配符: ${pattern}`);
    }
    await containedOrConfig(sourceRoot, pattern.replaceAll('*', '__coverage_glob__'), repo.name, fieldPath);
    const matches = [];
    try {
      for await (const candidate of glob(pattern, { cwd: sourceRoot })) {
        const normalized = posix.normalize(candidate.replaceAll('\\', '/'));
        if (normalized === '.' || normalized === lockPath) continue;
        const candidateAbs = await containedOrConfig(
          sourceRoot,
          normalized,
          repo.name,
          fieldPath,
        );
        const candidateStats = await stat(candidateAbs);
        if (candidateStats.isFile()) matches.push(normalized);
      }
    } catch (cause) {
      if (cause instanceof RenderError) throw cause;
      throw configError(repo.name, `${fieldPath} 无法展开: ${pattern}`, cause);
    }
    if (!matches.length) {
      throw configError(repo.name, `${fieldPath} 没有匹配任何输入文件: ${pattern}`);
    }
    for (const match of matches) files.add(match);
  }
  for (const versionPath of versionSources.paths) {
    await containedOrConfig(sourceRoot, versionPath, repo.name, 'site.versionSources.source');
    files.add(versionPath);
  }

  let closure;
  try {
    closure = await computeResourceClosure({
      root: sourceRoot,
      resources: [...files].sort().map((path) => ({ path, role: 'input' })),
    });
  } catch (cause) {
    throw configError(repo.name, '覆盖输入摘要计算失败', cause);
  }
  const snapshot = {
    sha256: closure.digest,
    inputs: closure.resources.map(({ path, sha256 }) => ({ path, sha256 })),
  };
  const versionLockSha256 = await artifactGraphLockDigest(sourceRoot, repo);
  if (versionLockSha256 !== undefined) {
    snapshot.artifactGraphVersionLockSha256 = versionLockSha256;
  }
  assertValid(snapshot, siteCoverageLockSchema, `${repo.name} site-coverage-lock.json`);
  return { snapshot, versionSources };
}

function gitReadEnv(extra = {}) {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...extra };
}

function gitReadArgv(args) {
  return ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args];
}

function git(root, args, repoName) {
  try {
    return execFileSync('git', gitReadArgv(args), {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitReadEnv(),
    }).trimEnd();
  } catch (cause) {
    const detail = String(cause.stderr || cause.message).trim();
    throw configError(repoName, `Git 命令失败: git ${args.join(' ')}${detail ? `: ${detail}` : ''}`, cause);
  }
}

function splitLines(text) {
  return text ? text.split(/\r?\n/).filter(Boolean) : [];
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function coverageGitStatus(sourceRoot, repo, snapshot, baseline) {
  const gitRoot = git(sourceRoot, ['rev-parse', '--show-toplevel'], repo.name);
  const head = git(sourceRoot, ['rev-parse', 'HEAD'], repo.name);
  const lockAbs = resolve(sourceRoot, repo.site.coverage.lock);
  const lockGitPath = relative(gitRoot, lockAbs).replaceAll('\\', '/');
  const coverageCommit = git(sourceRoot, ['log', '-1', '--format=%H', '--', lockGitPath], repo.name) || null;
  const sourceGitPath = relative(gitRoot, sourceRoot).replaceAll('\\', '/') || '.';
  const knownInputs = new Set([...(baseline?.inputs || []), ...snapshot.inputs].map((entry) => {
    return relative(gitRoot, resolve(sourceRoot, entry.path)).replaceAll('\\', '/');
  }));
  if (snapshot.artifactGraphVersionLockSha256 || baseline?.artifactGraphVersionLockSha256) {
    knownInputs.add(
      relative(gitRoot, resolve(sourceRoot, 'artifacts/traceability-version-lock.json')).replaceAll('\\', '/'),
    );
  }
  const changed = new Set();
  const collect = (lines) => {
    for (const path of lines) if (knownInputs.has(path)) changed.add(path);
  };
  if (coverageCommit) {
    collect(splitLines(git(sourceRoot, ['diff', '--name-only', '--no-renames', `${coverageCommit}..${head}`], repo.name)));
  } else {
    for (const path of knownInputs) changed.add(path);
  }
  collect(splitLines(git(sourceRoot, ['diff', '--cached', '--name-only', '--no-renames'], repo.name)));
  // status 在禁用 optional locks 时保留索引，并按内容判断变化；-z 保留路径原字节。
  const worktreeStatus = git(sourceRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames'], repo.name);
  collect(worktreeStatus.split('\0').filter(Boolean).map((entry) => entry.slice(3)));
  collect(splitLines(git(sourceRoot, ['ls-files', '--others', '--exclude-standard'], repo.name)));

  const suggestions = coverageCommit
    ? [
        `git diff ${coverageCommit}..HEAD -- ${shellQuote(sourceGitPath)}`,
        `git diff --cached -- ${shellQuote(sourceGitPath)}`,
        `git diff -- ${shellQuote(sourceGitPath)}`,
      ]
    : [
        `git status --short -- ${shellQuote(sourceGitPath)}`,
        `git diff HEAD -- ${shellQuote(sourceGitPath)}`,
      ];
  return { coverageCommit, changed: [...changed].sort(), suggestions };
}

async function readCoverageBaseline(sourceRoot, repo) {
  const lockPath = repo.site.coverage.lock;
  const lockAbs = await containedOrConfig(sourceRoot, lockPath, repo.name, 'site.coverage.lock');
  if (!existsSync(lockAbs)) return null;
  let baseline;
  try {
    baseline = JSON.parse(await readFileContained(sourceRoot, lockPath, { encoding: 'utf8' }));
  } catch (cause) {
    throw configError(repo.name, `覆盖快照 JSON 解析失败: ${lockPath}: ${cause.message}`, cause);
  }
  assertValid(baseline, siteCoverageLockSchema, `${repo.name} site-coverage-lock.json`);
  return baseline;
}

async function refreshCoverageLock(root, repo) {
  const sourceRoot = await repoSourceRoot(root, repo);
  // 已存在的写入目标必须已经是覆盖快照，避免错误配置把普通项目文件当作锁覆盖。
  await readCoverageBaseline(sourceRoot, repo);
  const { snapshot } = await computeCoverageSnapshot(sourceRoot, repo);
  try {
    await writeFileAtomic(sourceRoot, repo.site.coverage.lock, `${JSON.stringify(snapshot, null, 2)}\n`);
  } catch (cause) {
    throw configError(repo.name, `覆盖快照写入失败: ${repo.site.coverage.lock}`, cause);
  }
  console.log(`[render-public-site --refresh-coverage] ${repo.name}: 已写入 ${repo.site.coverage.lock}`);
  console.log(`[render-public-site --refresh-coverage] ${repo.name}: coverage-sha256=${snapshot.sha256}`);
}

async function reportCoverageStatus(root, repo) {
  if (!repo.site.coverage) throw configError(repo.name, 'site.coverage 未配置');
  const sourceRoot = await repoSourceRoot(root, repo);
  const baseline = await readCoverageBaseline(sourceRoot, repo);
  const { snapshot, versionSources } = await computeCoverageSnapshot(sourceRoot, repo);
  const gitStatus = coverageGitStatus(sourceRoot, repo, snapshot, baseline);
  const consistent = baseline !== null
    && baseline.sha256 === snapshot.sha256
    && JSON.stringify(baseline.inputs) === JSON.stringify(snapshot.inputs)
    && baseline.artifactGraphVersionLockSha256 === snapshot.artifactGraphVersionLockSha256;
  const state = baseline === null ? '缺失' : consistent ? '一致' : '落后';
  console.log(`[render-public-site --status] ${repo.name}: ${state}`);
  console.log(`  覆盖提交: ${gitStatus.coverageCommit || '（覆盖快照尚未提交）'}`);
  console.log(`  当前输入摘要: ${snapshot.sha256}`);
  console.log(`  快照输入摘要: ${baseline?.sha256 || '（缺失）'}`);
  if (snapshot.artifactGraphVersionLockSha256 !== undefined) {
    console.log(`  artifact-graph 版本锁摘要: ${snapshot.artifactGraphVersionLockSha256}`);
  }
  console.log('  变化文件:');
  if (gitStatus.changed.length) {
    for (const path of gitStatus.changed) console.log(`    - ${path}`);
  } else {
    console.log('    - （无）');
  }
  console.log('  版本源当前值:');
  if (versionSources.values.length) {
    for (const item of versionSources.values) {
      console.log(`    - ${item.token}=${item.renderedValue} (${item.source}#${item.pointer})`);
    }
  } else {
    console.log('    - （未配置）');
  }
  console.log('  建议 git diff:');
  for (const command of gitStatus.suggestions) console.log(`    ${command}`);
  if (!consistent) {
    throw new RenderError(`[render-public-site --status] ${repo.name}: 覆盖快照${baseline === null ? '缺失' : '落后'}`, 1);
  }
}

// --- 树摘要（基于 computeResourceClosure，排除 site-baseline.json 自身，防 hash 循环） ---
async function treeDigest(rootAbs, files) {
  const closure = await computeResourceClosure({
    root: rootAbs,
    resources: files.map((path) => ({ path, role: 'input' })),
  });
  return closure.digest;
}

async function listTargetFiles(rootAbs) {
  const out = [];
  async function walk(d) {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const fp = join(d, e.name);
      if (e.isDirectory()) await walk(fp);
      else out.push(relative(rootAbs, fp).replaceAll('\\', '/'));
    }
  }
  await walk(rootAbs);
  return out.filter((f) => f !== 'site-baseline.json').sort();
}

// 泄漏扫描统一入口：命中归为 RenderError(exit 1)，其余异常原样抛出。
function scanOrThrow(relPath, text, leakLiterals) {
  try {
    scanLeak(relPath, text, { literals: leakLiterals });
  } catch (err) {
    if (err instanceof LeakScanError) throw new RenderError(err.message, 1);
    throw err;
  }
}

function decodeBasicEntities(value) {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function assertRenderedContentContract(repoName, outputs) {
  const violations = [];
  const angleHintRe = /(?:把|将|请把|请将)?[^。！？\n]{0,18}尖括号(?:里|内|中)[^。！？\n]{0,24}(?:换|替换|改|填)|(?:替换|修改|填写)[^。！？\n]{0,14}尖括号/;
  for (const out of outputs) {
    if (!out.path.endsWith('.html') || out.path.startsWith('assets/')) continue;
    const masked = out.text
      .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => m.replace(/[^\n]/g, ' '));
    const lineOf = (offset) => {
      let line = 1;
      for (let i = 0; i < offset && i < masked.length; i += 1) {
        if (masked[i] === '\n') line += 1;
      }
      return line;
    };

    const seenTitleOffsets = new Set();
    const inspectTitleCandidate = (offset, tagLabel, innerHtml) => {
      if (seenTitleOffsets.has(offset)) return;
      seenTitleOffsets.add(offset);
      const withoutCode = innerHtml
        .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, ' ')
        .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, ' ')
        .replace(/<button\b[^>]*>[\s\S]*?<\/button>/gi, ' ')
        .replace(/<[^>]+>/g, '');
      const hit = /`[^`\r\n]+`/.exec(decodeBasicEntities(withoutCode));
      if (hit) {
        violations.push(
          `${out.path}:L${lineOf(offset)} <${tagLabel}> 文本残留未解析反引号 ${hit[0]}（请改用支持行内 Markdown 的组件语法，或移除纯文本属性中的反引号）`,
        );
      }
    };

    for (const m of masked.matchAll(/<(h[1-4]|figcaption)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      inspectTitleCandidate(m.index, m[1].toLowerCase(), m[2]);
    }
    for (const m of masked.matchAll(/<(strong|span|div|p)\b[^>]*\bclass\s*=\s*["'][^"']*\b(?:callout-title|card-title|doc-card-title|diagram-title)\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/gi)) {
      inspectTitleCandidate(m.index, `${m[1].toLowerCase()}.title`, m[2]);
    }

    for (const pm of masked.matchAll(/<(p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const plain = decodeBasicEntities(pm[2].replace(/<[^>]+>/g, '')).trim();
      if (!angleHintRe.test(plain)) continue;
      const afterPara = masked.slice(pm.index + pm[0].length);
      const nextHeadingIdx = afterPara.search(/<h[1-3]\b/i);
      const sectionWindow = nextHeadingIdx >= 0 ? afterPara.slice(0, nextHeadingIdx) : afterPara;
      const promptMatch = /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bprompt-card\b[^"']*["'][^>]*>[\s\S]*?<pre\b[^>]*><code\b[^>]*>([\s\S]*?)<\/code><\/pre>/i.exec(sectionWindow);
      const promptPlain = promptMatch ? decodeBasicEntities(promptMatch[1].replace(/<[^>]+>/g, '')) : '';
      if (!promptMatch || !/<[^<>\s][^<>\r\n]{0,80}>/.test(promptPlain)) {
        violations.push(
          `${out.path}:L${lineOf(pm.index)} 导语提示替换尖括号内容，但紧邻的提示词卡片内不存在任何 <...> 占位符（请删除悬空提示或补齐占位符）`,
        );
      }
    }

    // 3) 检测中文引号/标点紧贴 ** 导致的未闭合 Markdown 加粗语法泄漏（忽略 code/pre/kbd/svg，防嵌套与误报）
    const withoutSvg = masked.replace(/<svg\b[\s\S]*?<\/svg>/gi, (m) => m.replace(/[^\n]/g, ' '));
    const checkBoldLeakInText = (offset, tagLabel, rawInner) => {
      const textOnly = decodeBasicEntities(
        rawInner
          .replace(/<(?:ul|ol)\b[\s\S]*$/i, '')
          .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, 'x')
          .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, 'x')
          .replace(/<kbd\b[^>]*>[\s\S]*?<\/kbd>/gi, 'x')
          .replace(/<[^>]+>/g, ''),
      ).replace(/\s+/g, ' ');
      const leakBold = /(?<![A-Za-z0-9_/])\*\*(?![*\s])[^*]{1,240}(?<![*\s])\*\*(?![A-Za-z0-9_/])/.exec(textOnly);
      if (leakBold) {
        violations.push(
          `${out.path}:L${lineOf(offset)} <${tagLabel}> 文本残留未解析加粗标记 ${leakBold[0]}（中文引号或标点紧贴 ** 常导致 CommonMark 无法闭合，请调整加粗边界或在 ** 外侧留空格）`,
        );
      }
    };
    for (const em of withoutSvg.matchAll(/<(p|td|th|h[1-5]|figcaption)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      checkBoldLeakInText(em.index, em[1].toLowerCase(), em[2]);
    }
    for (const em of withoutSvg.matchAll(/<li\b[^>]*>([\s\S]*?)(?=<\/li>|<li\b)/gi)) {
      checkBoldLeakInText(em.index, 'li', em[1]);
    }
    for (const em of withoutSvg.matchAll(/<strong\b[^>]*\bclass\s*=\s*["'][^"']*\bcallout-title\b[^"']*["'][^>]*>([\s\S]*?)<\/strong>/gi)) {
      checkBoldLeakInText(em.index, 'strong.callout-title', em[1]);
    }
  }
  if (violations.length) {
    throw new RenderError(
      `[render-public-site] ${repoName}: 正文机械合同检查未通过:\n  - ${violations.join('\n  - ')}`,
      1,
    );
  }
}

function decodeUtf8(bytes, label) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new TypeError(`${label} must be valid UTF-8（文件须为合法的 UTF-8 编码文本）`, { cause });
  }
}

function siteMetadata(pagesDoc, tokens) {
  const text = (value, label) => replaceMarkdownTokens(value, tokens, label);
  return {
    site: {
      title: text(pagesDoc.site.title, 'site.title'),
      ...(pagesDoc.site.tagline === undefined ? {} : {
        tagline: text(pagesDoc.site.tagline, 'site.tagline'),
      }),
      ...(pagesDoc.site.description === undefined ? {} : {
        description: text(pagesDoc.site.description, 'site.description'),
      }),
      ...(pagesDoc.site.version === undefined ? {} : {
        version: text(pagesDoc.site.version, 'site.version'),
      }),
      ...(pagesDoc.site.productKind === undefined ? {} : {
        productKind: pagesDoc.site.productKind,
      }),
    },
    ...(pagesDoc.groups === undefined ? {} : {
      groups: pagesDoc.groups.map((group) => ({
        ...group,
        title: text(group.title, `group ${group.id} title`),
      })),
    }),
  };
}

async function markdownOutputs(root, repo, dirRel, pagesDoc, tokens) {
  const templateName = repo.site.template || 'modern';
  if (!['modern', 'editorial'].includes(templateName)) {
    throw new TypeError(`unsupported template: ${templateName}（当前仅支持内置模板 modern 与兼容别名 editorial）`);
  }
  const containedDir = await resolveContained(root, dirRel);
  const expected = new Set(pagesDoc.pages.map((page) => `${page.id}.md`));
  const actual = new Set((await readdir(containedDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name));
  const mismatches = [
    ...[...expected].filter((name) => !actual.has(name)).map((name) => `missing ${name}`),
    ...[...actual].filter((name) => !expected.has(name)).map((name) => `undeclared ${name}`),
  ].sort();
  if (mismatches.length) {
    throw new TypeError(
      `Markdown source set does not match pages.json: ${mismatches.join(', ')}（站点目录下的 .md 文件须与 pages.json 页面清单一一对应）`,
    );
  }

  const contentAssetPaths = new Set();
  const pages = [];
  for (const page of pagesDoc.pages) {
    const rel = join(dirRel, `${page.id}.md`);
    const source = decodeUtf8(await readFileContained(root, rel), `${page.id}.md`);
    const compiled = compileMarkdown(source, { pageId: page.id, tokens });
    compiled.assets.forEach((path) => contentAssetPaths.add(path));
    pages.push({
      ...page,
      title: replaceMarkdownTokens(page.title, tokens, `page ${page.id} title`),
      ...(page.navTitle === undefined ? {} : {
        navTitle: replaceMarkdownTokens(page.navTitle, tokens, `page ${page.id} navTitle`),
      }),
      ...(page.summary === undefined ? {} : {
        summary: replaceMarkdownTokens(page.summary, tokens, `page ${page.id} summary`),
      }),
      blocks: compiled.blocks,
    });
  }

  const assetOutputs = [];
  const assetHashes = {};
  const svgSources = {};
  for (const path of [...contentAssetPaths].sort()) {
    const bytes = await readFileContained(root, join(dirRel, path));
    const lowerPath = path.toLowerCase();
    let text = '';
    if (lowerPath.endsWith('.svg')) {
      text = decodeUtf8(bytes, path);
      assertSafeSvg(text, path);
      svgSources[path] = text;
    } else if (lowerPath.endsWith('.html')) {
      text = decodeUtf8(bytes, path);
    }
    assetHashes[path] = digestBytes(bytes).slice(0, 8);
    assetOutputs.push({ path, text, bytes });
  }

  const rendered = renderModernSite({
    ...siteMetadata(pagesDoc, tokens),
    pages,
    assetHashes,
    svgSources,
  });
  const outputs = rendered.pages.map((page) => {
    const text = `<!-- generated by skill-family-doc-render -->\n${page.text}`;
    return { path: page.path, text, bytes: Buffer.from(text, 'utf8') };
  });
  for (const asset of rendered.assets) {
    const bytes = asset.bytes ?? await readFile(asset.source);
    outputs.push({ path: asset.path, text: decodeUtf8(bytes, asset.path), bytes });
  }
  outputs.push(...assetOutputs);
  return outputs;
}

function assertGitTracked(root, repo, targetRel, files) {
  const targetPosix = targetRel.replaceAll('\\', '/');
  const expected = files.map((f) => `${targetPosix}/${f}`);
  let missing = 0;
  for (const f of expected) {
    try {
      execFileSync('git', gitReadArgv(['ls-files', '--error-unmatch', f]), {
        cwd: root,
        stdio: 'pipe',
        env: gitReadEnv(),
      });
    } catch (cause) {
      if (cause?.status === 1) {
        console.error(`[assert-git] ${repo.name}: 未被 Git 索引跟踪（请先 git add）: ${f}`);
        missing++;
        continue;
      }
      const detail = String(cause?.stderr || cause?.message || '').trim();
      throw configError(
        repo.name,
        `Git 索引查询失败: git ls-files --error-unmatch ${f}${detail ? `: ${detail}` : ''}`,
        cause,
      );
    }
  }
  if (missing) throw new RenderError(`[assert-git] ${repo.name}: ${missing} 个渲染文件未被 Git 索引跟踪`, 1);
  console.log(`[assert-git] ${repo.name}: 全部渲染文件均已被 Git 索引跟踪`);
}

async function buildRepoTokens(root, sourceAbs, repo) {
  const version = await pkgVersion(root, repo.source, repo.name);
  const versionSources = await loadVersionSources(sourceAbs, repo);
  const tn = tokenName(repo.name);
  return {
    [`@${tn}_TAG@`]: (repo.tagPrefix || `${repo.name}-v`) + version,
    [`@${tn}_VERSION@`]: version,
    ...(repo.site?.tokens || {}),
    ...versionSources.tokens,
  };
}

// --- 渲染单仓 ---
async function renderRepo(root, repo, release, leakLiterals, { check, assertGit, inputOnly = false, checkContentContract = false }) {
  const site = repo.site;
  const dirRel = join(repo.source, site.dir);
  const pagesRel = join(dirRel, site.pages);
  const targetRel = join(repo.source, site.target);
  const sourceAbs = resolve(root, repo.source);
  const dirAbs = resolve(root, dirRel);
  const targetAbs = resolve(root, targetRel);
  const rootSourceRel = relative(root, sourceAbs).replaceAll('\\', '/');
  const sourceTargetRel = relative(sourceAbs, targetAbs).replaceAll('\\', '/');
  const sourceDirRel = relative(sourceAbs, dirAbs).replaceAll('\\', '/');
  const contained = (rel) => rel !== '' && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('/');
  const overlaps = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  if (!(rootSourceRel === '' || contained(rootSourceRel)) || !contained(sourceTargetRel) || !contained(sourceDirRel) || overlaps(sourceTargetRel, sourceDirRel)) {
    throw new RenderError(
      `[render-public-site] ${repo.name}: site.target 必须严格收容于 repo.source，且不得与 site.dir 相同或重叠 (source=${repo.source}, dir=${site.dir}, target=${site.target})`,
      2,
    );
  }
  if (!existsSync(resolve(root, pagesRel))) {
    throw new RenderError(`[render-public-site] ${repo.name}: pages.json 未找到: ${pagesRel}`, 2);
  }
  const pagesDoc = await readJsonContained(root, pagesRel, 'pages.json', repo.name);
  assertValid(pagesDoc, pagesSchema, `${repo.name} pages.json`);
  const ordered = pagesDoc.pages.every((p) => Number.isSafeInteger(p.order))
    ? [...pagesDoc.pages].sort((a, b) => a.order - b.order)
    : [...pagesDoc.pages];
  const pagerPages = ordered.filter((p) => p.inPager !== false);

  function navHtml(currentId) {
    const items = ordered
      .map((p) => `    <a href="${p.id}.html"${p.id === currentId ? ' class="active" aria-current="page"' : ''}>${p.title}</a>`)
      .join('\n');
    return `<nav class="toc" aria-label="主要导航">\n${items}\n  </nav>`;
  }
  function pagerHtml(currentId) {
    const idx = pagerPages.findIndex((p) => p.id === currentId);
    if (idx < 0) return '';
    const prev = pagerPages[(idx - 1 + pagerPages.length) % pagerPages.length];
    const next = pagerPages[(idx + 1) % pagerPages.length];
    return `<nav class="pager" aria-label="教程翻页">\n    <a href="${prev.id}.html">← ${prev.title}</a>\n    <span class="spacer"></span>\n    <a href="${next.id}.html">${next.title} →</a>\n  </nav>`;
  }
  function footerHtml() {
    const owner = release.owner || 'your-org';
    return `<footer class="site">\n  <div>© ${owner} · <a href="https://www.apache.org/licenses/LICENSE-2.0" rel="noopener noreferrer">Apache-2.0</a></div>\n  <div class="generated">generated by skill-family-doc-render</div>\n</footer>`;
  }

  // 版本占位符：保留按 repo 名自动派生的兼容 token；显式 JSON 版本源最后覆盖静态 token。
  const tokens = await buildRepoTokens(root, sourceAbs, repo);
  function replaceTokens(s) {
    let out = s;
    for (const [k, v] of Object.entries(tokens)) out = out.split(k).join(String(v));
    return out;
  }

  // --- 内存渲染全部产物（页面 + assets + .nojekyll）；任何失败发生在写盘之前 ---
  // outputs: { path: target 内相对路径, text: 扫描用文本, bytes: 落盘字节 }
  let outputs;
  if (site.format === 'markdown-v1' || site.format === 'markdown-v2') {
    if (!pagesDoc.site?.title) {
      throw configError(repo.name, 'Markdown 站点 pages.json 必须包含 site.title');
    }
    try {
      outputs = await markdownOutputs(root, repo, dirRel, pagesDoc, tokens);
    } catch (cause) {
      throw configError(repo.name, `${site.format} 输入错误: ${cause.message}`, cause);
    }
  } else {
    if (pagesDoc.groups !== undefined || pagesDoc.site?.title !== undefined) {
      throw configError(repo.name, 'Markdown 页面清单必须显式配置 site.format（如 markdown-v2）');
    }
    outputs = [];
    for (const p of ordered) {
      let html = await readFileContained(root, join(dirRel, p.id + '.html'), { encoding: 'utf8' });
      html = html
        .replace(/<!--NAV-->/g, navHtml(p.id))
        .replace(/<!--PAGER-->/g, pagerHtml(p.id))
        .replace(/<!--FOOTER-->/g, footerHtml());
      html = replaceTokens(html);
      // 未替换的 @TOKEN@ 占位符残留 fail-fast（防占位符幻觉静默穿透进产物 / 基线 / 发布）
      const residual = html.match(/@[A-Z0-9_]+@/g);
      if (residual) {
        throw new RenderError(
          `[render-public-site] ${repo.name}: ${p.id}.html 残留未替换的占位符: ${[...new Set(residual)].join(', ')}`,
          2,
        );
      }
      const out = '<!-- generated by skill-family-doc-render -->\n' + html;
      outputs.push({ path: p.id + '.html', text: out, bytes: Buffer.from(out, 'utf8') });
    }
    // 旧 HTML 兼容模式继续复制项目自有资源，并对 SVG 强制执行主动内容安全校验。
    const assetSrc = resolve(root, dirRel, 'assets');
    if (existsSync(assetSrc)) {
      for (const f of (await readdir(assetSrc)).sort()) {
        const lowerExt = extname(f).toLowerCase();
        if (['.html', '.css', '.js', '.svg'].includes(lowerExt)) {
          const bytes = await readFileContained(root, join(dirRel, 'assets', f));
          const text = lowerExt === '.svg' ? decodeUtf8(bytes, `assets/${f}`) : bytes.toString('utf8');
          if (lowerExt === '.svg') {
            try {
              assertSafeSvg(text, `assets/${f}`);
            } catch (cause) {
              throw configError(repo.name, `旧模式 SVG 安全校验失败: ${cause.message}`, cause);
            }
          }
          outputs.push({ path: 'assets/' + f, text, bytes });
        }
      }
    }
  }
  // .nojekyll：禁止 GitHub Pages 跑 Jekyll
  outputs.push({ path: '.nojekyll', text: '', bytes: Buffer.alloc(0) });

  // 写盘前统一泄漏扫描：页面与 assets 同一规则（对解码后内容）
  for (const o of outputs) scanOrThrow(`${repo.name}/${o.path}`, o.text, leakLiterals);
  if (checkContentContract) assertRenderedContentContract(repo.name, outputs);
  if (inputOnly) return;

  // 逐文件 sha256（harness digestBytes），--check 与基线逐文件比对用
  const digests = {};
  for (const o of outputs) digests[o.path] = digestBytes(o.bytes);
  const files = Object.keys(digests).sort();

  if (check) {
    if (!existsSync(targetAbs)) {
      throw new RenderError(
        `[render-public-site --check] ${repo.name}: 目标 ${targetRel} 不存在，请先运行渲染`,
        1,
      );
    }
    const baselineRel = join(targetRel, 'site-baseline.json');
    if (!existsSync(resolve(root, baselineRel))) {
      throw new RenderError(
        `[render-public-site --check] ${repo.name}: 未找到磁盘基线 site-baseline.json（请先运行渲染）`,
        1,
      );
    }
    let base;
    try {
      base = JSON.parse(await readFileContained(root, baselineRel, { encoding: 'utf8' }));
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new RenderError(
          `[render-public-site --check] ${repo.name}: site-baseline.json JSON 解析失败（基线损坏，请重新渲染）: ${err.message}`,
          1,
        );
      }
      throw err;
    }
    assertValid(base, siteBaselineSchema, `${repo.name} site-baseline.json`);

    const drift = [];
    // 1) 内存渲染产物 vs 基线逐文件摘要：抓「源改未重渲」与「渲染器回归」
    for (const f of files) {
      if (!(f in base.digests)) drift.push(`基线缺少文件（源新增未重渲）: ${f}`);
      else if (base.digests[f] !== digests[f]) drift.push(`内容漂移（源已改未重渲或渲染器回归）: ${f}`);
    }
    for (const f of Object.keys(base.digests)) {
      if (!(f in digests)) drift.push(`基线仍有但源渲染已不产生: ${f}`);
    }
    // 2) 磁盘 target 实际文件清单 vs baseline.files：抓 docs/ 被手工增删文件
    const diskFiles = await listTargetFiles(targetAbs);
    const baseSet = new Set(base.files);
    const diskSet = new Set(diskFiles);
    for (const f of diskFiles) if (!baseSet.has(f)) drift.push(`target 多出未登记文件: ${f}`);
    for (const f of base.files) if (!diskSet.has(f)) drift.push(`target 缺少基线文件: ${f}`);
    // 3) 磁盘产物内容 vs 基线树摘要：抓产物被手工修改
    const diskHash = await treeDigest(targetAbs, diskFiles);
    if (diskHash !== base.sha256) drift.push('磁盘产物树摘要与基线不一致（产物被手工修改）');

    if (drift.length) {
      throw new RenderError(
        `[render-public-site --check] ${repo.name}: 漂移:\n  - ${drift.join('\n  - ')}`,
        1,
      );
    }
    console.log(`[render-public-site --check] ${repo.name}: 一致，无漂移`);
    if (assertGit) assertGitTracked(root, repo, targetRel, files);
    return;
  }

  // assert-git 必须在任何 target 变更前完成，避免门禁失败留下部分替换结果。
  if (assertGit) assertGitTracked(root, repo, targetRel, files);

  // --- 写盘事务化：在目标目录的 canonical parent 内创建 sibling staging，
  // 写入和发布均使用 Foundation 公共目录发布 API。 ---
  await resolveContained(root, targetRel);
  const targetParent = await realpath(dirname(targetAbs));
  const targetSegment = basename(targetAbs);
  const staging = await mkdtemp(join(targetParent, '.sf-doc-render-'));
  let treeHash;
  let publicationAttempted = false;
  try {
    for (const o of outputs) await writeFileAtomic(staging, o.path, o.bytes);
    treeHash = await treeDigest(staging, files);
    await writeFileAtomic(staging, 'site-baseline.json', JSON.stringify({ sha256: treeHash, files, digests }, null, 2));
    const targetExists = existsSync(targetAbs);
    if (!targetExists) {
      const manifest = await createFixedSetPublicationManifest({ sourceRoot: staging, targetParent, targetSegment });
      publicationAttempted = true;
      const receipt = await publishFixedSet({ sourceRoot: staging, targetParent, targetSegment, manifest });
      if (receipt.status !== 'succeeded') {
        if (receipt.commitState === 'not-committed') await rm(staging, { recursive: true, force: true });
        throw new Error(`[render-public-site] ${repo.name}: 目录发布失败 (${receipt.status}): ${receipt.error?.message ?? 'unknown'}`);
      }
    } else {
      publicationAttempted = true;
      const result = await replaceFixedSetAtomic({ sourceRoot: staging, targetParent, targetSegment });
      try {
        await rm(result.displacedTargetPath, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new Error(`[render-public-site] ${repo.name}: 发布已成功、旧目标清理失败: ${result.displacedTargetPath}; ${cleanupError.message}`, { cause: cleanupError });
      }
    }
    console.log(`[render-public-site] ${repo.name}: 已渲染 ${ordered.length} 页 + assets 到 ${targetRel}`);
    console.log(`[render-public-site] ${repo.name}: tree-sha256=${treeHash.slice(0, 16)}…`);
  } catch (err) {
    const preCommit = err?.details?.phase === 'pre-commit' && err?.details?.publicationState === 'not-published' && err?.details?.commitState === 'not-committed';
    if (!publicationAttempted || preCommit) await rm(staging, { recursive: true, force: true });
    throw err;
  }

}

const PUBLIC_SITE_REPO_RE = /^[A-Za-z0-9_.-]+\/[a-z0-9][a-z0-9-]*-site$/;
const LEGACY_SITE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function isValidHttpsPagesUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('https://') || /[\s\\<>"'\u0000-\u001f\u007f]/u.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

async function assertPublicSitePublishingContract(root, repo) {
  const site = repo.site || {};
  const violations = [];

  if (site.publicSiteRepo !== undefined) {
    if (site.legacySiteRepoAllowlist === true) {
      if (!LEGACY_SITE_REPO_RE.test(site.publicSiteRepo)) {
        violations.push(
          `site.publicSiteRepo "${site.publicSiteRepo}" 不是合法的 <owner>/<repo> GitHub 仓库坐标`,
        );
      }
    } else if (!PUBLIC_SITE_REPO_RE.test(site.publicSiteRepo)) {
      violations.push(
        `site.publicSiteRepo "${site.publicSiteRepo}" 违反命名规范：必须匹配 /^[A-Za-z0-9_.-]+\\/[a-z0-9][a-z0-9-]*-site$/（独立公开文档仓统一以 -site 结尾，禁止使用 -doc、-docs、-pages、-wiki 等后缀；若属历史存量仓库，须显式声明 "legacySiteRepoAllowlist": true）`,
      );
    }
  }

  const sourceRoot = await repoSourceRoot(root, repo);

  if (site.pagesUrl !== undefined) {
    if (!isValidHttpsPagesUrl(site.pagesUrl)) {
      violations.push(
        `site.pagesUrl "${site.pagesUrl}" 非法：必须为有效的 https:// GitHub Pages 访问地址（如 "https://<owner>.github.io/<id>-site/"）`,
      );
    } else {
      const readmePaths = Array.isArray(site.publicReadmePaths) && site.publicReadmePaths.length
        ? site.publicReadmePaths
        : ['README.md'];
      for (const [index, readmeRel] of readmePaths.entries()) {
        const fieldLabel = site.publicReadmePaths ? `site.publicReadmePaths[${index}]` : 'README.md';
        if (readmeRel.split('/').includes('..')) {
          throw configError(repo.name, `${fieldLabel} 不能包含 .. 路径段: ${readmeRel}`);
        }
        const readmeAbs = await containedOrConfig(sourceRoot, readmeRel, repo.name, fieldLabel);
        if (!existsSync(readmeAbs) || !(await stat(readmeAbs)).isFile()) {
          violations.push(
            `公开说明文档 ${readmeRel} 不存在：声明 site.pagesUrl 后，请在公开仓库 README 顶部补齐显式 GitHub Pages 在线文档入口 ${site.pagesUrl}`,
          );
          continue;
        }
        const readmeText = await readFileContained(sourceRoot, readmeRel, { encoding: 'utf8' });
        const visibleReadme = readmeText.replace(/<!--[\s\S]*?-->/g, '');
        if (!visibleReadme.includes(site.pagesUrl)) {
          violations.push(
            `公开说明文档 ${readmeRel} 未包含完整的 GitHub Pages 链接文本 ${site.pagesUrl}：请在公开仓库 README 顶部补齐显式 GitHub Pages 在线文档入口`,
          );
        }
        const pagesRelInSource = join(site.dir, site.pages);
        if (existsSync(resolve(sourceRoot, pagesRelInSource))) {
          const pagesDoc = await readJsonContained(sourceRoot, pagesRelInSource, 'pages.json', repo.name);
          assertValid(pagesDoc, pagesSchema, `${repo.name} pages.json`);
          const tokens = await buildRepoTokens(root, sourceRoot, repo);
          let tocCheck;
          try {
            tocCheck = inspectReadmeTocSync({
              readmeText,
              pagesDoc,
              pagesUrl: site.pagesUrl,
              readmeRel,
              tokens,
            });
          } catch (cause) {
            if (cause instanceof ReadmeTocError) {
              throw new RenderError(`[render-public-site] ${repo.name}: ${cause.message}`, cause.exitCode, cause);
            }
            throw cause;
          }
          if (!tocCheck.ok && tocCheck.drifted) {
            violations.push(
              `${tocCheck.message}：请运行 skill-family-doc-render --sync-readme-toc --repo ${repo.name} 同步派生目录`,
            );
          }
        }
      }
    }
  }

  // 版本源同版强校验、随包 USER-GUIDE.md 覆盖闭环及可选 exports 公开能力面校验
  if (site.versionSources && typeof site.versionSources === 'object') {
    const { values } = await loadVersionSources(sourceRoot, repo);
    const releaseBySource = new Map();
    const publicPkgBySource = new Map();
    const pkgDocsBySource = new Map();

    for (const item of values) {
      if (item.pointer !== '/version') continue;
      const def = site.versionSources[item.token] || {};
      const hasAffix = Boolean(def.prefix || def.suffix);
      const normalizedSource = posix.normalize(item.source.replaceAll('\\', '/'));
      const base = posix.basename(normalizedSource);
      if (base === 'release.json') {
        const prev = releaseBySource.get(normalizedSource);
        if (!prev || (prev.hasAffix && !hasAffix)) {
          releaseBySource.set(normalizedSource, { ...item, normalizedSource, hasAffix });
        }
      } else if (base === 'package.json') {
        let pkgDoc = pkgDocsBySource.get(normalizedSource);
        if (!pkgDoc) {
          pkgDoc = JSON.parse(await readFileContained(sourceRoot, normalizedSource, { encoding: 'utf8' }));
          pkgDocsBySource.set(normalizedSource, pkgDoc);
        }
        if (pkgDoc && pkgDoc.private !== true) {
          const prev = publicPkgBySource.get(normalizedSource);
          if (!prev || (prev.hasAffix && !hasAffix)) {
            publicPkgBySource.set(normalizedSource, { ...item, normalizedSource, pkgDoc, hasAffix });
          }
        }
      }
    }

    const releaseEntries = [...releaseBySource.values()];
    const publicPkgEntries = [...publicPkgBySource.values()];

    for (const relEntry of releaseEntries) {
      for (const pkgEntry of publicPkgEntries) {
        if (String(relEntry.value) !== String(pkgEntry.value)) {
          violations.push(
            `站点发布版本源 ${relEntry.token}（${relEntry.normalizedSource}=${relEntry.value}）与公开包版本源 ${pkgEntry.token}（${pkgEntry.normalizedSource}=${pkgEntry.value}）不一致：请保持站点发布版本与主包版本完全一致后再渲染与发版`,
          );
        }
      }
    }

    if (site.coverage && publicPkgEntries.length) {
      const { snapshot } = await computeCoverageSnapshot(sourceRoot, repo);
      const coveredPaths = new Set(snapshot.inputs.map((entry) => entry.path));
      let siteTextCorpus = null;

      for (const pkgEntry of publicPkgEntries) {
        const pkgDir = posix.dirname(pkgEntry.normalizedSource);
        const guideRel = pkgDir === '.' ? 'USER-GUIDE.md' : `${pkgDir}/USER-GUIDE.md`;
        const guideAbs = await containedOrConfig(sourceRoot, guideRel, repo.name, 'USER-GUIDE.md');
        if (existsSync(guideAbs) && (await stat(guideAbs)).isFile() && !coveredPaths.has(guideRel)) {
          violations.push(
            `公开包随包手册 ${guideRel} 尚未纳入 site.coverage.inputs：请将其加入覆盖输入列表，避免手册大改后绕过文档站覆盖检查`,
          );
        }

        const pkgExports = pkgEntry.pkgDoc?.exports;
        if (site.coverage.checkPackageExports === true && pkgExports && typeof pkgExports === 'object' && !Array.isArray(pkgExports)) {
          if (siteTextCorpus === null) {
            const pagesDoc = await readJsonContained(sourceRoot, join(site.dir, site.pages), 'pages.json', repo.name);
            const parts = [];
            for (const page of pagesDoc.pages) {
              const mdRel = join(site.dir, `${page.id}.md`);
              const htmlRel = join(site.dir, `${page.id}.html`);
              if (existsSync(resolve(sourceRoot, mdRel))) {
                parts.push(await readFileContained(sourceRoot, mdRel, { encoding: 'utf8' }));
              } else if (existsSync(resolve(sourceRoot, htmlRel))) {
                parts.push(await readFileContained(sourceRoot, htmlRel, { encoding: 'utf8' }));
              }
            }
            siteTextCorpus = parts.join('\n');
          }
          const pkgName = String(pkgEntry.pkgDoc.name || '').trim();
          const missingSubpaths = [];
          for (const exportKey of Object.keys(pkgExports)) {
            if (!exportKey.startsWith('./') || exportKey === './package.json' || pkgExports[exportKey] === null) continue;
            const subpath = exportKey.replace(/^\.\//, '');
            const fullImport = pkgName ? `${pkgName}/${subpath}` : exportKey;
            if (!siteTextCorpus.includes(fullImport) && !siteTextCorpus.includes(exportKey)) {
              missingSubpaths.push(fullImport);
            }
          }
          if (missingSubpaths.length) {
            violations.push(
              `公开包 ${pkgName || pkgEntry.normalizedSource} 存在未写入公开文档站的子路径导出（共 ${missingSubpaths.length} 项）：${missingSubpaths.join('、')}`,
            );
          }
        }
      }
    }
  }

  if (violations.length) {
    throw new RenderError(
      `[render-public-site] ${repo.name}: 公开文档站发布与覆盖合同检查未通过:\n  - ${violations.join('\n  - ')}`,
      1,
    );
  }
}

function projectRecoveryPrompt(repoName) {
  return `请使用 skill-family-docs-build-site 处理仓库 ${repoName} 的知识站检查失败。先读取 public-release.json 和 skill-family-doc-render --check-project --repo ${repoName} 的实际输出，再判断需要内容刷新、纯渲染还是修正配置。不提前刷新覆盖快照，不手改生成产物。`;
}

function projectCheckError(repoName, cause, fallbackExitCode = 1) {
  const exitCode = Number.isInteger(cause?.exitCode) ? cause.exitCode : fallbackExitCode;
  return new RenderError(
    `[render-public-site --check-project] ${repoName}: public-release.json 检查失败\n`
    + `实际原因: ${cause.message}\n`
    + `恢复提示: ${projectRecoveryPrompt(repoName)}`,
    exitCode,
    cause,
  );
}

function attachDocsCheck(error, finished, attempted, notReached) {
  error.docsCheck = { finished, attempted, notReached };
  return error;
}

async function checkProject(root, repo, release, leakLiterals) {
  const finished = [];
  const stages = [
    {
      id: CHECK_STAGE_IDS[0],
      run: async () => {
        await renderRepo(root, repo, release, leakLiterals, {
          check: false,
          assertGit: false,
          inputOnly: true,
          checkContentContract: true,
        });
        await assertPublicSitePublishingContract(root, repo);
        console.log(`[render-public-site --check-project] ${repo.name}: 输入、公开安全与正文机械合同通过`);
      },
    },
    {
      id: CHECK_STAGE_IDS[1],
      run: async () => {
        await reportCoverageStatus(root, repo);
      },
    },
    {
      id: CHECK_STAGE_IDS[2],
      run: async () => {
        await renderRepo(root, repo, release, leakLiterals, { check: true, assertGit: false });
      },
    },
    {
      id: CHECK_STAGE_IDS[3],
      run: async () => {
        const sourceRoot = await repoSourceRoot(root, repo);
        const targetDir = await containedOrConfig(sourceRoot, repo.site.target, repo.name, 'site.target');
        const pagesDoc = await readJsonContained(sourceRoot, join(repo.site.dir, repo.site.pages), 'pages.json', repo.name);
        await checkRenderedLinks({ targetRoot: targetDir, pageIds: pagesDoc.pages.map((page) => page.id) });
        console.log(`[render-public-site --check-project] ${repo.name}: 内部链接与资源通过`);
        console.log(`[render-public-site --check-project] ${repo.name}: public-release.json 只读项目检查通过`);
      },
    },
  ];
  try {
    for (const stage of stages) {
      await stage.run();
      finished.push(stage.id);
    }
  } catch (cause) {
    const remaining = stages.map((stage) => stage.id).filter((id) => !finished.includes(id));
    throw attachDocsCheck(
      projectCheckError(repo.name, cause),
      finished,
      remaining[0] ?? null,
      remaining.slice(1),
    );
  }
}

function subjectRevision(root) {
  try {
    return execFileSync('git', gitReadArgv(['rev-parse', 'HEAD']), {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitReadEnv(),
    }).trim();
  } catch {
    return undefined;
  }
}

function asRenderError(error) {
  if (error instanceof RenderError) return error;
  if (error instanceof ProofError) return new RenderError(error.message, error.exitCode, error);
  return error;
}

async function emitProjectConclusion({
  outputPath,
  root,
  repoName,
  ok,
  exitCode,
  message,
  cause = null,
  docsCheck,
  repoSelected = true,
}) {
  const outcome = mapScanToOutcome({
    ok,
    exitCode,
    finished: docsCheck?.finished || [],
    attempted: docsCheck?.attempted || null,
    notReached: docsCheck?.notReached || (ok ? [] : [...CHECK_STAGE_IDS]),
    repoSelected,
    cause,
  });
  const conclusion = buildDocsConclusion({
    entry: conclusionEntryForRepo(repoName),
    subjectRef: `${root}::${repoName}`,
    subjectRevision: subjectRevision(root),
    checked: outcome.checked,
    limitations: outcome.limitations,
    completion: outcome.completion,
    code: outcome.code,
    summary: outcome.summary,
    details: {
      mechanical: true,
      repo: repoName,
      exitCode,
      findings: ok ? [] : [message],
    },
  });
  const receipt = await writeProfessionalConclusion(outputPath, conclusion);
  console.log(`[render-public-site --check-project] ${repoName}: professional conclusion written to ${receipt.path}`);
  return receipt;
}

async function emitProjectConclusionOrThrow(args, primaryError) {
  try {
    await emitProjectConclusion(args);
  } catch (cause) {
    const writeError = asRenderError(cause);
    if (primaryError) {
      throw new RenderError(`${primaryError.message}\n${writeError.message}`, 2, writeError);
    }
    throw writeError;
  }
  if (primaryError) throw primaryError;
}

function takeValue(argv, i, flag, flags, key) {
  if (flags[key] !== null) {
    throw new RenderError(`[render-public-site] 参数错误: ${flag} 重复出现，取值语义不明确`, 2);
  }
  const value = argv[i + 1];
  if (value === undefined || value === '' || value.startsWith('-')) {
    throw new RenderError(`[render-public-site] ${flag} 后必须跟一个有效取值（不能缺省，且值不能是另一个选项）`, 2);
  }
  flags[key] = value;
  return i + 1;
}

function projectModeError(flags, message) {
  const error = projectCheckError(
    flags.repoArg ?? '<missing>',
    new RenderError(message, 2),
    2,
  );
  error.repoArg = flags.repoArg;
  if (flags.conclusionOutput && isAbsolute(flags.conclusionOutput)) {
    error.conclusionOutput = flags.conclusionOutput;
  }
  return error;
}

  // 闭集解析：允许参数包括 --root <dir> / --check / --assert-git / --status /
  // --refresh-coverage / --sync-readme-toc / --check-project /
  // --conclusion-output <absolute-path> / --read-proof / --proof-root <root> /
  // --proof <relative> / --check-layout / --viewports <px,px,...> /
  // --strict-visual-load / --check-stale-limits / --repo <name> / --help / -h。
  // 未知选项、游离位置参数、重复取值参数、--repo 缺值或值本身是另一个选项，
  // 均以 RenderError（exit 2）失败，错误信息指出具体参数。不引入 CLI 框架。
  // --help / -h 由 main() 统一呈现：闭集解析先于配置读取与写盘，打印 USAGE_TEXT 后退出 0。
const USAGE_TEXT = `skill-family-doc-render — config-driven GitHub Pages knowledge-site renderer

Usage:
  skill-family-doc-render [--root <dir>] render every repo with a site field (writes)
  skill-family-doc-render --check        read-only drift check against the on-disk site-baseline.json
  skill-family-doc-render --repo <name>  render / check a single repo by name
  skill-family-doc-render --assert-git   assert rendered files are tracked in the Git index, then render
  skill-family-doc-render --check --assert-git
                                        read-only drift and Git index tracking checks
  skill-family-doc-render --status --repo <name>
                                        read-only coverage status and Git changes
  skill-family-doc-render --refresh-coverage --repo <name>
                                        refresh only site-coverage-lock.json
  skill-family-doc-render --sync-readme-toc [--repo <name>] [--root <dir>]
                                        atomically sync derived TOC markers in public README files
  skill-family-doc-render --check-layout [--repo <name>] [--viewports 320,390,768,1280] [--strict-visual-load]
                                        read-only multi-viewport HTML layout overflow and visual-load inspection
  skill-family-doc-render [--root <dir>] --check-stale-limits [--repo <name>]
                                        read-only stale restriction check across SKILL.md and docs
  skill-family-doc-render --check-project --repo <name>
                                        read-only input, coverage, render and link checks
  skill-family-doc-render --check-project --repo <name> --conclusion-output <absolute-path>
                                        same read-only checks, then exclusive-write a professional conclusion
  skill-family-doc-render --read-proof --proof-root <root> --proof <relative>
                                        read one docs-family professional conclusion; do not rescan

Reads public-release.json from --root <dir> (defaults to current working directory) except --read-proof.
退出码约定：0 通过 | 1 检出漂移/覆盖落后/泄漏/死链/版面溢出/严格视觉负荷/过时限制 | 2 配置、参数或语法输入错误。`;

async function runLayoutCheck(root, repo, parsedViewports, strictVisualLoad) {
  const sourceRoot = await repoSourceRoot(root, repo);
  const targetDir = await containedOrConfig(sourceRoot, repo.site.target, repo.name, 'site.target');
  if (!existsSync(targetDir)) {
    throw new RenderError(
      `[render-public-site --check-layout] ${repo.name}: 目标 ${repo.site.target} 不存在，请先运行站点渲染`,
      1,
    );
  }
  const pagesDoc = await readJsonContained(sourceRoot, join(repo.site.dir, repo.site.pages), 'pages.json', repo.name);
  assertValid(pagesDoc, pagesSchema, `${repo.name} pages.json`);
  const result = await checkLayoutOverflow({
    targetRoot: targetDir,
    pageIds: pagesDoc.pages.map((page) => page.id),
    viewports: parsedViewports,
    strictVisualLoad,
  });
  const report = formatLayoutOverflowReport(result, repo.name);
  if (result.ok) {
    console.log(report);
    return;
  }
  throw new RenderError(report, 1);
}

async function runSyncReadmeToc(root, repo, leakLiterals) {
  const site = repo.site || {};
  if (!isValidHttpsPagesUrl(site.pagesUrl)) {
    throw configError(
      repo.name,
      `--sync-readme-toc 需要有效的 https:// site.pagesUrl，当前值: ${String(site.pagesUrl ?? '(缺失)')}`,
    );
  }
  const sourceRoot = await repoSourceRoot(root, repo);
  const pagesRel = join(site.dir, site.pages);
  if (!existsSync(resolve(sourceRoot, pagesRel))) {
    throw configError(repo.name, `pages.json 未找到: ${pagesRel}`);
  }
  const pagesDoc = await readJsonContained(sourceRoot, pagesRel, 'pages.json', repo.name);
  assertValid(pagesDoc, pagesSchema, `${repo.name} pages.json`);
  const tokens = await buildRepoTokens(root, sourceRoot, repo);

  const readmePaths = Array.isArray(site.publicReadmePaths) && site.publicReadmePaths.length
    ? site.publicReadmePaths
    : ['README.md'];

  let markedCount = 0;
  let updatedCount = 0;
  for (const [index, readmeRel] of readmePaths.entries()) {
    const fieldLabel = site.publicReadmePaths ? `site.publicReadmePaths[${index}]` : 'README.md';
    if (readmeRel.split('/').includes('..')) {
      throw configError(repo.name, `${fieldLabel} 不能包含 .. 路径段: ${readmeRel}`);
    }
    const readmeAbs = await containedOrConfig(sourceRoot, readmeRel, repo.name, fieldLabel);
    if (!existsSync(readmeAbs) || !(await stat(readmeAbs)).isFile()) {
      continue;
    }
    let syncRes;
    try {
      syncRes = await syncReadmeTocFile({
        sourceRoot,
        readmeRel,
        pagesDoc,
        pagesUrl: site.pagesUrl,
        tokens,
        leakLiterals,
      });
    } catch (cause) {
      if (cause instanceof ReadmeTocError) {
        throw new RenderError(`[render-public-site --sync-readme-toc] ${repo.name}: ${cause.message}`, cause.exitCode, cause);
      }
      throw cause;
    }
    if (!syncRes.present) continue;
    markedCount += 1;
    if (syncRes.changed) {
      updatedCount += 1;
      console.log(`[render-public-site --sync-readme-toc] ${repo.name}: 已同步派生目录 -> ${readmeRel}`);
    } else {
      console.log(`[render-public-site --sync-readme-toc] ${repo.name}: 派生目录已最新（无写入） -> ${readmeRel}`);
    }
  }

  if (markedCount === 0) {
    throw configError(
      repo.name,
      `未在目标公开 README（${readmePaths.join(', ')}）中找到 <!-- doc-render:toc:start --> / <!-- doc-render:toc:end --> 标记区`,
    );
  }
  return { markedCount, updatedCount };
}

async function runStaleLimitsCheck(root, repo) {
  const sourceRoot = await repoSourceRoot(root, repo);
  const result = await checkStaleRestrictions({ workspaceRoot: sourceRoot });
  const report = formatStaleRestrictionsReport(result, repo.name);
  if (result.ok) {
    console.log(report);
    return;
  }
  throw new RenderError(report, 1);
}

function parseArgs(argv) {
  const flags = {
    check: false,
    assertGit: false,
    status: false,
    refreshCoverage: false,
    syncReadmeToc: false,
    checkProject: false,
    readProof: false,
    checkLayout: false,
    strictVisualLoad: false,
    checkStaleLimits: false,
    rootArg: null,
    repoArg: null,
    conclusionOutput: null,
    proofRoot: null,
    proof: null,
    viewports: null,
    parsedViewports: undefined,
    help: false,
  };
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '--check') {
      flags.check = true;
    } else if (arg === '--assert-git') {
      flags.assertGit = true;
    } else if (arg === '--status') {
      flags.status = true;
    } else if (arg === '--refresh-coverage') {
      flags.refreshCoverage = true;
    } else if (arg === '--sync-readme-toc') {
      flags.syncReadmeToc = true;
    } else if (arg === '--check-project') {
      flags.checkProject = true;
    } else if (arg === '--read-proof') {
      flags.readProof = true;
    } else if (arg === '--check-layout') {
      flags.checkLayout = true;
    } else if (arg === '--strict-visual-load') {
      flags.strictVisualLoad = true;
    } else if (arg === '--check-stale-limits') {
      flags.checkStaleLimits = true;
    } else if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--root') {
      i = takeValue(argv, i, '--root', flags, 'rootArg');
    } else if (arg === '--repo') {
      if (flags.repoArg !== null) {
        throw new RenderError('[render-public-site] 参数错误: --repo 重复出现，取值语义不明确', 2);
      }
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('-')) {
        throw new RenderError('[render-public-site] --repo 后必须跟一个有效的 repo 名（不能缺省，且值不能是另一个选项）', 2);
      }
      flags.repoArg = value;
      i += 1;
    } else if (arg === '--conclusion-output') {
      i = takeValue(argv, i, '--conclusion-output', flags, 'conclusionOutput');
    } else if (arg === '--proof-root') {
      i = takeValue(argv, i, '--proof-root', flags, 'proofRoot');
    } else if (arg === '--proof') {
      i = takeValue(argv, i, '--proof', flags, 'proof');
    } else if (arg === '--viewports') {
      i = takeValue(argv, i, '--viewports', flags, 'viewports');
    } else if (arg.startsWith('-')) {
      throw new RenderError(`[render-public-site] 参数错误: 未知选项 ${arg}`, 2);
    } else {
      throw new RenderError(`[render-public-site] 参数错误: 未知位置参数 ${arg}`, 2);
    }
    i += 1;
  }
  if (flags.viewports !== null && !flags.checkLayout) {
    throw new RenderError('[render-public-site] 参数错误: --viewports 只能与 --check-layout 一起使用', 2);
  }
  if (flags.strictVisualLoad && !flags.checkLayout) {
    throw new RenderError('[render-public-site] 参数错误: --strict-visual-load 只能与 --check-layout 一起使用', 2);
  }
  if (flags.viewports !== null) {
    try {
      flags.parsedViewports = parseViewportList(flags.viewports);
    } catch (cause) {
      throw new RenderError(`[render-public-site] 参数错误: ${cause.message}`, 2, cause);
    }
  }
  if (flags.syncReadmeToc && (flags.check || flags.assertGit || flags.status || flags.refreshCoverage || flags.checkProject || flags.readProof || flags.checkLayout || flags.checkStaleLimits || flags.help || flags.conclusionOutput)) {
    throw new RenderError('[render-public-site] 参数错误: --sync-readme-toc 不能与其他检查、覆盖、证明或帮助选项组合', 2);
  }
  if (flags.checkLayout && (flags.check || flags.assertGit || flags.status || flags.refreshCoverage || flags.syncReadmeToc || flags.checkProject || flags.readProof || flags.checkStaleLimits || flags.help || flags.conclusionOutput)) {
    throw new RenderError('[render-public-site] 参数错误: --check-layout 不能与其他检查、覆盖、证明或帮助选项组合', 2);
  }
  if (flags.checkStaleLimits && (flags.check || flags.assertGit || flags.status || flags.refreshCoverage || flags.syncReadmeToc || flags.checkProject || flags.readProof || flags.checkLayout || flags.help || flags.conclusionOutput)) {
    throw new RenderError('[render-public-site] 参数错误: --check-stale-limits 不能与其他检查、覆盖、证明或帮助选项组合', 2);
  }
  if (flags.status && flags.refreshCoverage) {
    throw new RenderError('[render-public-site] 参数错误: --status 与 --refresh-coverage 不能同时使用', 2);
  }
  if ((flags.status || flags.refreshCoverage) && (flags.check || flags.assertGit)) {
    throw new RenderError('[render-public-site] 参数错误: 覆盖命令不能与 --check 或 --assert-git 组合', 2);
  }
  if ((flags.status || flags.refreshCoverage) && flags.repoArg === null) {
    throw new RenderError('[render-public-site] 参数错误: --status 与 --refresh-coverage 必须配合 --repo <name>', 2);
  }
  if (flags.readProof && flags.checkProject) {
    throw new RenderError('[render-public-site] 参数错误: --check-project 与 --read-proof 互斥', 2);
  }
  if (flags.readProof && (flags.check || flags.assertGit || flags.status || flags.refreshCoverage || flags.help || flags.conclusionOutput || flags.repoArg || flags.rootArg || flags.checkLayout || flags.checkStaleLimits)) {
    throw new RenderError('[render-public-site] 参数错误: --read-proof 不能与检查、覆盖、Git、帮助或 --conclusion-output 组合', 2);
  }
  if (flags.readProof && (flags.proofRoot === null || flags.proof === null)) {
    throw new RenderError('[render-public-site] 参数错误: --read-proof 必须配合 --proof-root <root> 与 --proof <relative>', 2);
  }
  if (!flags.readProof && (flags.proofRoot !== null || flags.proof !== null)) {
    throw new RenderError('[render-public-site] 参数错误: --proof-root 与 --proof 只能与 --read-proof 一起使用', 2);
  }
  if (flags.conclusionOutput && !flags.checkProject) {
    throw new RenderError('[render-public-site] 参数错误: --conclusion-output 只能与 --check-project 一起使用', 2);
  }
  if (flags.conclusionOutput && !isAbsolute(flags.conclusionOutput)) {
    throw projectModeError(flags, '参数错误: --conclusion-output 必须是绝对路径');
  }
  if (flags.checkProject && (flags.check || flags.assertGit || flags.status || flags.refreshCoverage || flags.help || flags.checkLayout || flags.checkStaleLimits)) {
    throw projectModeError(flags, '参数错误: --check-project 不能与其他检查、覆盖、Git 或帮助模式组合');
  }
  if (flags.checkProject && flags.repoArg === null) {
    throw projectModeError(flags, '参数错误: --check-project 必须配合 --repo <name>');
  }
  return flags;
}

// argv: CLI 参数（不含 node/script 名）；cwd: 工作区根（public-release.json 所在目录）。
// 返回退出码 0；可预期失败抛 RenderError（携带 exitCode），其余异常原样抛出。
// 多仓遍历失败隔离：每 repo try/catch 收集结果，全部遍历完后汇总，任一失败整体非零退出；
// 单个 repo 内部（含泄漏扫描命中）保持 fail-fast。
export async function main(argv = process.argv.slice(2), { cwd = process.cwd() } = {}) {
  // 闭集解析在读取任何配置或写盘之前完成；参数失败时目标树一个字节都不动。
  const parsed = parseArgs(argv);
  const {
    check,
    assertGit,
    status,
    refreshCoverage,
    syncReadmeToc,
    checkProject: projectCheck,
    readProof,
    checkLayout,
    strictVisualLoad,
    checkStaleLimits,
    rootArg,
    repoArg,
    conclusionOutput,
    proofRoot,
    proof,
    parsedViewports,
    help,
  } = parsed;
  if (help) {
    console.log(USAGE_TEXT);
    return 0;
  }

  const root = rootArg !== null ? resolve(cwd, rootArg) : resolve(cwd);

  if (readProof) {
    const result = await readProfessionalProof({ proofRoot, proofPath: proof });
    console.log(JSON.stringify(result, null, 2));
    const code = readProofExitCode(result.status);
    if (code === 0) return 0;
    throw new RenderError(result.reason, code);
  }

  // --- 读取发布配置 ---
  const releasePath = resolve(root, 'public-release.json');
  if (!existsSync(releasePath)) {
    const cause = new RenderError('[render-public-site] 未找到 public-release.json', 2);
    const error = projectCheck ? projectCheckError(repoArg, cause, 2) : cause;
    if (projectCheck && conclusionOutput) {
      await emitProjectConclusionOrThrow({
        outputPath: conclusionOutput,
        root,
        repoName: repoArg,
        ok: false,
        exitCode: 2,
        message: error.message,
        cause: error,
        repoSelected: false,
      }, error);
    }
    throw error;
  }
  let release;
  try {
    release = await readJsonContained(root, 'public-release.json', 'public-release.json', '(workspace)');
    assertValid(release, publicReleaseSchema, 'public-release.json');
  } catch (cause) {
    if (projectCheck) {
      const error = projectCheckError(repoArg, cause, 2);
      if (conclusionOutput) {
        await emitProjectConclusionOrThrow({
          outputPath: conclusionOutput,
          root,
          repoName: repoArg,
          ok: false,
          exitCode: 2,
          message: error.message,
          cause: error,
          repoSelected: Boolean(repoArg),
        }, error);
      }
      throw error;
    }
    throw cause;
  }

  // 泄漏扫描追加字面量（来自配置；路径类用 forbiddenPublicPaths，任意私有词用 privateLiterals）
  const leakLiterals = [
    ...(release.forbiddenPublicPaths || []),
    ...(release.privateLiterals || []),
  ];

  // 选 repo：所有带 site 者；--repo 指定则只取该 name
  let selected = (release.repos || []).filter((r) => r.site);
  if (repoArg) {
    const hit = selected.find((r) => r.name === repoArg);
    if (!hit) {
      const cause = new RenderError(`[render-public-site] 未找到带 site 的 repo: ${repoArg}`, 2);
      const error = projectCheck ? projectCheckError(repoArg, cause, 2) : cause;
      if (projectCheck && conclusionOutput) {
        await emitProjectConclusionOrThrow({
          outputPath: conclusionOutput,
          root,
          repoName: repoArg,
          ok: false,
          exitCode: 2,
          message: error.message,
          cause: error,
          repoSelected: false,
        }, error);
      }
      throw error;
    }
    selected = [hit];
  }
  if (!selected.length) {
    const error = new RenderError('[render-public-site] public-release.json 中没有带 site 字段的 repo', 2);
    if (projectCheck && conclusionOutput) {
      await emitProjectConclusionOrThrow({
        outputPath: conclusionOutput,
        root,
        repoName: repoArg ?? '<missing>',
        ok: false,
        exitCode: 2,
        message: error.message,
        cause: error,
        repoSelected: false,
      }, error);
    }
    throw error;
  }

  const results = [];
  for (const repo of selected) {
    try {
      if (status) await reportCoverageStatus(root, repo);
      else if (refreshCoverage) await refreshCoverageLock(root, repo);
      else if (syncReadmeToc) await runSyncReadmeToc(root, repo, leakLiterals);
      else if (checkLayout) await runLayoutCheck(root, repo, parsedViewports, strictVisualLoad);
      else if (checkStaleLimits) await runStaleLimitsCheck(root, repo);
      else if (projectCheck) {
        let scanError = null;
        try {
          await checkProject(root, repo, release, leakLiterals);
        } catch (cause) {
          scanError = cause;
        }
        if (conclusionOutput) {
          try {
            await emitProjectConclusion({
              outputPath: conclusionOutput,
              root,
              repoName: repo.name,
              ok: !scanError,
              exitCode: scanError ? (Number.isInteger(scanError.exitCode) ? scanError.exitCode : 1) : 0,
              message: scanError ? scanError.message : 'ok',
              cause: scanError,
              docsCheck: scanError?.docsCheck || { finished: [...CHECK_STAGE_IDS], attempted: null, notReached: [] },
              repoSelected: true,
            });
          } catch (cause) {
            const writeError = asRenderError(cause);
            results.push({
              name: repo.name,
              ok: false,
              exitCode: 2,
              message: scanError ? `${scanError.message}\n${writeError.message}` : writeError.message,
              cause: writeError,
            });
            continue;
          }
        }
        if (scanError) {
          results.push({
            name: repo.name,
            ok: false,
            exitCode: Number.isInteger(scanError.exitCode) ? scanError.exitCode : 1,
            message: scanError.message,
            cause: scanError,
          });
          continue;
        }
      } else await renderRepo(root, repo, release, leakLiterals, { check, assertGit });
      results.push({ name: repo.name, ok: true });
    } catch (err) {
      results.push({
        name: repo.name,
        ok: false,
        exitCode: Number.isInteger(err?.exitCode) ? err.exitCode : 1,
        message: err.message,
        cause: err,
      });
    }
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    // 汇总报告哪些成功哪些失败；退出码取失败中最严重一类（配置类 2 优先于漂移/泄漏类 1）
    const exitCode = failed.some((f) => f.exitCode === 2) ? 2 : 1;
    const lines = results.map((r) => (r.ok ? `  ✓ ${r.name}: 成功` : `  ✗ ${r.name}: ${r.message}`));
    const aggregate = new RenderError(
      `[render-public-site] ${failed.length}/${results.length} 个 repo 失败:\n${lines.join('\n')}`,
      exitCode,
    );
    if (failed.length === 1 && failed[0].cause?.code) {
      aggregate.code = failed[0].cause.code;
      aggregate.details = failed[0].cause.details;
    }
    throw aggregate;
  }
  return 0;
}

// CLI 自执行（直接 node scripts/render-public-site.mjs 时；bin 入口亦走 main）
const invokedAsCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err.message);
      process.exitCode = err instanceof RenderError ? err.exitCode : 1;
    });
}
