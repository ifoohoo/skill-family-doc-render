// SPDX-License-Identifier: Apache-2.0
// @feature DOC3 @scenario S-06
// README 派生目录防漂移与原子同步模块：
// 基于 pages.json 与 site.pagesUrl 确定性生成 Markdown 目录区，
// 仅替换 <!-- doc-render:toc:start --> 与 <!-- doc-render:toc:end --> 之间的内容，
// 写盘前执行解码防泄漏扫描并通过 Foundation writeFileAtomic 原子替换。

import { readFileContained, resolveContained, writeFileAtomic } from 'skill-family-harness-node';
import { scanLeak, LeakScanError } from './leak-scan.mjs';
import { replaceMarkdownTokens, MarkdownCompileError } from './markdown-compiler.mjs';

export const README_TOC_START = '<!-- doc-render:toc:start -->';
export const README_TOC_END = '<!-- doc-render:toc:end -->';

export class ReadmeTocError extends Error {
  constructor(message, exitCode = 2, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.exitCode = exitCode;
  }
}

function isValidHttpsUrl(value) {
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

/**
 * 扫描 README 文本中的目录派生标记区（自动忽略围栏代码块内的示例）。
 * 缺失配对、顺序颠倒或重复出现时抛出 exitCode=2 的 ReadmeTocError。
 */
export function locateReadmeTocRange(readmeText, label = 'README.md') {
  const text = String(readmeText ?? '');
  const starts = [];
  const ends = [];

  let offset = 0;
  let lineNo = 1;
  let fenceChar = null;
  let fenceLen = 0;

  while (offset <= text.length) {
    const nlIdx = text.indexOf('\n', offset);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    let isFenceLine = false;
    if (!fenceChar) {
      const openFence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (openFence && !(openFence[1][0] === '`' && openFence[2].includes('`'))) {
        fenceChar = openFence[1][0];
        fenceLen = openFence[1].length;
        isFenceLine = true;
      }
    } else {
      const closeFence = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeFence.test(line)) {
        fenceChar = null;
        fenceLen = 0;
        isFenceLine = true;
      }
    }

    if (!fenceChar && !isFenceLine) {
      let searchFrom = 0;
      while (searchFrom < line.length) {
        const hit = line.indexOf(README_TOC_START, searchFrom);
        if (hit === -1) break;
        starts.push({ index: offset + hit, line: lineNo });
        searchFrom = hit + README_TOC_START.length;
      }
      searchFrom = 0;
      while (searchFrom < line.length) {
        const hit = line.indexOf(README_TOC_END, searchFrom);
        if (hit === -1) break;
        ends.push({ index: offset + hit, line: lineNo });
        searchFrom = hit + README_TOC_END.length;
      }
    }

    if (nlIdx === -1) break;
    offset = nlIdx + 1;
    lineNo += 1;
  }

  if (starts.length === 0 && ends.length === 0) {
    return { present: false };
  }
  if (starts.length === 0) {
    throw new ReadmeTocError(
      `${label}:L${ends[0].line} 发现孤立的 ${README_TOC_END}，缺少对应的 ${README_TOC_START} 开始标记`,
      2,
    );
  }
  if (ends.length === 0) {
    throw new ReadmeTocError(
      `${label}:L${starts[0].line} 发现未闭合的 ${README_TOC_START}，缺少对应的 ${README_TOC_END} 结束标记`,
      2,
    );
  }
  if (starts.length > 1) {
    throw new ReadmeTocError(
      `${label}:L${starts[1].line} 存在重复的 ${README_TOC_START}（首次出现在 L${starts[0].line}），每份 README 仅允许保留一对目录标记`,
      2,
    );
  }
  if (ends.length > 1) {
    throw new ReadmeTocError(
      `${label}:L${ends[1].line} 存在重复的 ${README_TOC_END}（首次出现在 L${ends[0].line}），每份 README 仅允许保留一对目录标记`,
      2,
    );
  }
  if (ends[0].index < starts[0].index) {
    throw new ReadmeTocError(
      `${label}:L${ends[0].line} ${README_TOC_END} 出现在 ${README_TOC_START}（L${starts[0].line}）之前，请调整标记顺序`,
      2,
    );
  }

  const startIdx = starts[0].index;
  const startEndIdx = startIdx + README_TOC_START.length;
  const endIdx = ends[0].index;
  return {
    present: true,
    startIdx,
    startEndIdx,
    startLine: starts[0].line,
    endIdx,
    endLine: ends[0].line,
    currentInner: text.slice(startEndIdx, endIdx),
  };
}

function resolveText(value, tokens, label) {
  try {
    return replaceMarkdownTokens(String(value ?? ''), tokens, label).trim();
  } catch (cause) {
    if (cause instanceof MarkdownCompileError) {
      throw new ReadmeTocError(cause.message, 2, cause);
    }
    throw cause;
  }
}

function orderPages(pages) {
  const raw = (pages || []).map((p, index) => ({ ...p, _index: index }));
  const hasExplicitOrder = raw.every((p) => Number.isSafeInteger(p.order));
  return hasExplicitOrder
    ? [...raw].sort((a, b) => a.order - b.order)
    : [...raw].sort((a, b) => (a.order ?? a._index) - (b.order ?? b._index) || a._index - b._index);
}

/**
 * 基于 pages.json 与 site.pagesUrl 确定性派生 README 目录 Markdown 片段。
 */
export function renderReadmeTocBlock(pagesDoc, { pagesUrl, tokens = {} } = {}) {
  if (!isValidHttpsUrl(pagesUrl)) {
    throw new ReadmeTocError(
      `生成 README 派生目录需要有效的 https:// site.pagesUrl，当前值: ${String(pagesUrl ?? '(缺失)')}`,
      2,
    );
  }
  if (!pagesDoc || !Array.isArray(pagesDoc.pages) || pagesDoc.pages.length === 0) {
    throw new ReadmeTocError('pages.json 缺少有效的 pages 页面列表，无法派生 README 目录', 2);
  }

  const baseUrl = pagesUrl.endsWith('/') ? pagesUrl : `${pagesUrl}/`;
  const ordered = orderPages(pagesDoc.pages);
  const formatItem = (page) => {
    const title = resolveText(page.title, tokens, `page ${page.id} title`);
    const summary = typeof page.summary === 'string' && page.summary.trim()
      ? resolveText(page.summary, tokens, `page ${page.id} summary`)
      : '';
    const href = `${baseUrl}${page.id}.html`;
    return summary ? `- [${title}](${href})：${summary}` : `- [${title}](${href})`;
  };

  if (Array.isArray(pagesDoc.groups) && pagesDoc.groups.length > 0) {
    const defaultGroupId = pagesDoc.groups[0].id;
    const sections = [];
    for (const group of pagesDoc.groups) {
      const groupPages = ordered.filter((p) => (p.group || defaultGroupId) === group.id);
      if (!groupPages.length) continue;
      const groupTitle = resolveText(group.title, tokens, `group ${group.id} title`);
      sections.push([`### ${groupTitle}`, '', ...groupPages.map(formatItem)].join('\n'));
    }
    return sections.join('\n\n');
  }

  return ordered.map(formatItem).join('\n');
}

/**
 * 只读核验 README 目录标记区是否与 pages.json 一致。
 */
export function inspectReadmeTocSync({ readmeText, pagesDoc, pagesUrl, readmeRel = 'README.md', tokens = {} }) {
  const range = locateReadmeTocRange(readmeText, readmeRel);
  if (!range.present) {
    return { ok: true, present: false, drifted: false };
  }
  const expectedBlock = renderReadmeTocBlock(pagesDoc, { pagesUrl, tokens });
  const actualNormalized = range.currentInner.replaceAll('\r\n', '\n').trim();
  const expectedNormalized = expectedBlock.replaceAll('\r\n', '\n').trim();
  if (actualNormalized === expectedNormalized) {
    return { ok: true, present: true, drifted: false, expectedBlock };
  }
  return {
    ok: false,
    present: true,
    drifted: true,
    expectedBlock,
    message: `公开说明文档 ${readmeRel}（L${range.startLine}-L${range.endLine}）的派生目录标记区与 pages.json 不一致`,
  };
}

/**
 * 原子同步指定 README 的目录标记区；写盘前执行解码防泄漏扫描，无变化时零写入。
 */
export async function syncReadmeTocFile({
  sourceRoot,
  readmeRel,
  pagesDoc,
  pagesUrl,
  tokens = {},
  leakLiterals = [],
}) {
  await resolveContained(sourceRoot, readmeRel);
  const readmeText = await readFileContained(sourceRoot, readmeRel, { encoding: 'utf8' });
  const range = locateReadmeTocRange(readmeText, readmeRel);
  if (!range.present) {
    return { present: false, changed: false, readmeRel };
  }
  const expectedBlock = renderReadmeTocBlock(pagesDoc, { pagesUrl, tokens });
  const eol = readmeText.includes('\r\n') ? '\r\n' : '\n';
  const nextText = `${readmeText.slice(0, range.startEndIdx)}${eol}${expectedBlock.replaceAll('\n', eol)}${eol}${readmeText.slice(range.endIdx)}`;

  try {
    scanLeak(readmeRel, nextText, { literals: leakLiterals });
  } catch (err) {
    if (err instanceof LeakScanError) {
      throw new ReadmeTocError(err.message, 1, err);
    }
    throw err;
  }

  if (nextText === readmeText) {
    return { present: true, changed: false, readmeRel, expectedBlock };
  }

  await writeFileAtomic(sourceRoot, readmeRel, nextText);
  return { present: true, changed: true, readmeRel, expectedBlock };
}
