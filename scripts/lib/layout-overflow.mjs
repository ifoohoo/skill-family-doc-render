// SPDX-License-Identifier: Apache-2.0
// @feature DOC2 @scenario S-04
// @feature DOC3 @scenario S-07
// 多视口/宽元素版面溢出静态抽检（US-025）与低认知负荷静态视觉提示（DOC3）：
// 1) 检查已渲染 HTML 页面中无滚动容器的宽表格、无边界代码块、未缩放 SVG/图片、SVG 深色适配及固定像素宽度溢出风险；
// 2) 检查正文区低认知负荷信号（连续纯文字墙、高密度宽表、缺意义 alt 配图、连续堆叠大图、单页截图超过 3 帧、局部特写尺寸过大、全站总览图过多），支持 --strict-visual-load 阻断。
import { realpath } from 'node:fs/promises';
import { dirname, extname, relative, resolve } from 'node:path';
import { readFileContained, resolveContained } from 'skill-family-harness-node';

export const DEFAULT_VIEWPORTS = Object.freeze([320, 390, 768, 1280]);

export class LayoutOverflowError extends Error {
  constructor(findings, report) {
    super(report);
    this.findings = findings;
  }
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const VISUAL_LOAD_THRESHOLDS = Object.freeze({
  maxTextWallChars: 650,
  maxTableCols: 6,
  maxTableDataRows: 18,
  maxStackedFigures: 3,
  maxPageFigures: 3,
  maxCloseupWidthPx: 1600,
  maxCloseupHeightPx: 1000,
  maxSiteOverviewVisuals: 1,
});

const MEANINGLESS_ALT_RE = /^(?:image|img|screenshot|screen|pic|photo|capture|figure|untitled|截图|图片|配图)[-_\s\d]*(?:\.[a-z0-9]+)?$/i;
const FILE_EXT_ALT_RE = /\.(?:png|jpe?g|webp|svg|gif)$/i;
const CLOSEUP_HINT_RE = /(?:closeup|close-up|detail|crop|zoom|特写|局部)/i;
const OVERVIEW_HINT_RE = /(?:overview|panorama|full-workbench|full-screen|全站总览|全局总览|整屏总览|工作台总览)/i;

async function readLocalPngDimensions(targetDir, pagePath, srcAttr, cache) {
  if (!srcAttr || /^(?:[a-z]+:|\/\/|\/)/i.test(srcAttr)) return { width: null, height: null };
  const cleanSrc = srcAttr.split('#', 1)[0].split('?', 1)[0];
  if (extname(cleanSrc).toLowerCase() !== '.png') return { width: null, height: null };
  try {
    const imgAbs = await resolveContained(targetDir, relative(targetDir, resolve(dirname(pagePath), cleanSrc)));
    const imgRel = relative(targetDir, imgAbs).replaceAll('\\', '/');
    if (!cache.has(imgRel)) {
      const buf = await readFileContained(targetDir, imgRel);
      let dims = { width: null, height: null };
      if (
        buf.length >= 24
        && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
      ) {
        dims = { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
      cache.set(imgRel, dims);
    }
    return cache.get(imgRel);
  } catch {
    return { width: null, height: null };
  }
}

function countTableShape(innerHtml) {
  let maxCols = 0;
  let totalRows = 0;
  let theadRows = 0;
  const theadMatch = /<thead\b[^>]*>([\s\S]*?)<\/thead>/i.exec(innerHtml);
  if (theadMatch) {
    theadRows = [...theadMatch[1].matchAll(/<tr\b[^>]*>/gi)].length;
  }
  const rows = [...innerHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  totalRows = rows.length;
  for (const row of rows) {
    const cells = [...row[1].matchAll(/<(?:th|td)\b[^>]*>/gi)];
    if (cells.length > maxCols) maxCols = cells.length;
  }
  const hasHeaderOnlyFirstRow = !theadMatch && rows.length > 0 && /<th\b/i.test(rows[0][1]) && !/<td\b/i.test(rows[0][1]);
  const dataRows = Math.max(0, totalRows - (theadMatch ? theadRows : (hasHeaderOnlyFirstRow ? 1 : 0)));
  return { maxCols, dataRows };
}

function isMeaninglessFigureAlt(rawAlt) {
  const alt = String(rawAlt ?? '').trim();
  if (!alt) return true;
  if (FILE_EXT_ALT_RE.test(alt)) return true;
  return MEANINGLESS_ALT_RE.test(alt);
}

async function scanPageVisualLoad({
  htmlFile,
  masked,
  lineOfOffset,
  targetDir,
  pagePath,
  pngDimCache,
  visualLoadFindings,
  siteOverviewVisuals,
}) {
  const articleOpen = /<article\b[^>]*>/i.exec(masked);
  const scopeStart = articleOpen ? articleOpen.index + articleOpen[0].length : 0;
  const scopeEnd = articleOpen
    ? matchingCloseIndex(masked, scopeStart, 'article')
    : masked.length;

  const stack = [];
  const tagRe = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)\b[^>]*>/g;
  tagRe.lastIndex = scopeStart;

  let consecutiveParaChars = 0;
  let firstParaLine = null;
  let consecutiveVisuals = 0;
  let firstVisualLine = null;
  let pageFigureCount = 0;
  let fourthFigureLine = null;

  const flushTextWall = () => {
    if (consecutiveParaChars > VISUAL_LOAD_THRESHOLDS.maxTextWallChars && firstParaLine !== null) {
      visualLoadFindings.push({
        file: htmlFile,
        line: firstParaLine,
        kind: 'visual-load-text-wall',
        element: `连续纯文本段落（累计 ${consecutiveParaChars} 字符，超过 ${VISUAL_LOAD_THRESHOLDS.maxTextWallChars} 字符阈值）`,
        suggestion: '建议拆分为小节标题、列表、提示框或补充示意图/操作步骤，避免出现无停顿纯文字墙。',
      });
    }
    consecutiveParaChars = 0;
    firstParaLine = null;
  };

  const flushStackedVisuals = () => {
    if (consecutiveVisuals >= VISUAL_LOAD_THRESHOLDS.maxStackedFigures && firstVisualLine !== null) {
      visualLoadFindings.push({
        file: htmlFile,
        line: firstVisualLine,
        kind: 'visual-load-stacked-figures',
        element: `连续堆叠 ${consecutiveVisuals} 张配图或图表（中间缺少文字引导）`,
        suggestion: '建议在相邻配图之间补充简短引导段落或小节标题，帮助读者理解每张图的观察重点。',
      });
    }
    consecutiveVisuals = 0;
    firstVisualLine = null;
  };

  const inIgnoredContainer = () => stack.some((anc) => (
    anc.tag === 'header'
    || anc.tag === 'nav'
    || anc.tag === 'footer'
    || anc.tag === 'pre'
    || anc.tag === 'svg'
  ));

  const inNestedBlockContainer = () => stack.some((anc) => (
    anc.tag === 'aside'
    || anc.tag === 'blockquote'
    || anc.tag === 'li'
    || anc.tag === 'table'
    || anc.tag === 'figure'
    || anc.classes.includes('doc-card')
    || anc.classes.includes('doc-tabs')
    || anc.classes.includes('doc-steps')
  ));

  let m;
  while ((m = tagRe.exec(masked)) !== null) {
    if (m.index >= scopeEnd) break;
    const token = m[0];
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (closing) {
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k].tag === tag) {
          stack.length = k;
          break;
        }
      }
      continue;
    }

    const attrs = parseAttributes(token);
    const classes = (attrs.get('class') || '').split(/\s+/).filter(Boolean);
    const line = lineOfOffset(m.index);
    const selfClosing = /\/\s*>$/.test(token) || VOID_TAGS.has(tag);
    const node = { tag, line, classes, attrs };

    if (!inIgnoredContainer()) {
      const topLevelFlow = !inNestedBlockContainer();

      if (tag === 'p' && topLevelFlow) {
        flushStackedVisuals();
        const closeIdx = matchingCloseIndex(masked, m.index + token.length, 'p');
        const inner = masked.slice(m.index + token.length, closeIdx);
        const plainLen = stripTagsToText(inner).replace(/\s+/g, ' ').trim().length;
        if (plainLen > 0) {
          if (firstParaLine === null) firstParaLine = line;
          consecutiveParaChars += plainLen;
        }
      } else if (topLevelFlow && (/^h[2-5]$/.test(tag) || ['ul', 'ol', 'aside', 'blockquote', 'hr', 'pre'].includes(tag) || classes.includes('doc-cards') || classes.includes('doc-tabs') || classes.includes('file-tree') || classes.includes('code-card') || classes.includes('prompt-card') || classes.includes('table-scroll'))) {
        flushTextWall();
        flushStackedVisuals();
      }

      if (tag === 'table') {
        flushTextWall();
        flushStackedVisuals();
        const closeIdx = matchingCloseIndex(masked, m.index + token.length, 'table');
        const { maxCols, dataRows } = countTableShape(masked.slice(m.index + token.length, closeIdx));
        if (maxCols > VISUAL_LOAD_THRESHOLDS.maxTableCols || dataRows > VISUAL_LOAD_THRESHOLDS.maxTableDataRows) {
          visualLoadFindings.push({
            file: htmlFile,
            line,
            kind: 'visual-load-dense-table',
            element: `<table>（${maxCols} 列，${dataRows} 行数据）`,
            suggestion: `表格超过低认知负荷阈值（建议 <= ${VISUAL_LOAD_THRESHOLDS.maxTableCols} 列且 <= ${VISUAL_LOAD_THRESHOLDS.maxTableDataRows} 行数据），建议拆分维度或收敛展示列。`,
          });
        }
      }

      if (tag === 'figure' && (classes.includes('doc-figure') || classes.includes('diagram-frame'))) {
        flushTextWall();
        if (topLevelFlow) {
          if (firstVisualLine === null) firstVisualLine = line;
          consecutiveVisuals += 1;
        }
        const closeIdx = matchingCloseIndex(masked, m.index + token.length, 'figure');
        const figHtml = masked.slice(m.index + token.length, closeIdx);
        const isDocFigure = classes.includes('doc-figure');

        if (isDocFigure) {
          pageFigureCount += 1;
          if (pageFigureCount === VISUAL_LOAD_THRESHOLDS.maxPageFigures + 1) {
            fourthFigureLine = line;
          }
          const imgMatch = /<img\b[^>]*>/i.exec(figHtml);
          if (imgMatch) {
            const imgAttrs = parseAttributes(imgMatch[0]);
            const imgLine = lineOfOffset(m.index + token.length + imgMatch.index);
            const rawAlt = imgAttrs.get('alt') || '';
            const rawSrc = imgAttrs.get('src') || '';
            if (isMeaninglessFigureAlt(rawAlt)) {
              visualLoadFindings.push({
                file: htmlFile,
                line: imgLine,
                kind: 'visual-load-missing-figure-alt',
                element: `<figure class="doc-figure"><img src="${rawSrc}">（alt="${rawAlt}" 缺少可读语义）`,
                suggestion: '请为正文截图补充准确描述画面重点的中文 alt 文本（勿留空或仅填文件名），兼顾无障碍与灯箱标题显示。',
              });
            }
            if (CLOSEUP_HINT_RE.test(rawSrc) || CLOSEUP_HINT_RE.test(rawAlt)) {
              const pngDims = await readLocalPngDimensions(targetDir, pagePath, rawSrc, pngDimCache);
              const attrW = parsePxAttr(imgAttrs.get('width')) ?? parsePxStyle(imgAttrs.get('style') || '', 'width');
              const attrH = parsePxAttr(imgAttrs.get('height')) ?? parsePxStyle(imgAttrs.get('style') || '', 'height');
              const effW = pngDims.width ?? attrW;
              const effH = pngDims.height ?? attrH;
              if (
                (effW !== null && effW > VISUAL_LOAD_THRESHOLDS.maxCloseupWidthPx)
                || (effH !== null && effH > VISUAL_LOAD_THRESHOLDS.maxCloseupHeightPx)
              ) {
                visualLoadFindings.push({
                  file: htmlFile,
                  line: imgLine,
                  kind: 'visual-load-closeup-size',
                  element: `<img src="${rawSrc}">（局部特写尺寸 ${effW ?? '?'}x${effH ?? '?'}px 超出建议范围）`,
                  suggestion: `局部特写截图建议裁剪聚焦目标交互区（<= ${VISUAL_LOAD_THRESHOLDS.maxCloseupWidthPx}x${VISUAL_LOAD_THRESHOLDS.maxCloseupHeightPx}px），避免用整屏大图充当局部特写。`,
                });
              }
            }
            if (OVERVIEW_HINT_RE.test(rawSrc) || OVERVIEW_HINT_RE.test(rawAlt)) {
              siteOverviewVisuals.push({ file: htmlFile, line: imgLine, label: rawAlt || rawSrc });
            }
          }
        } else {
          const titleMatch = /class\s*=\s*["'][^"']*\bdiagram-title\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(figHtml);
          const diagramTitle = titleMatch ? stripTagsToText(titleMatch[1]).trim() : '';
          const expandMatch = /data-diagram-expand\s*=\s*["']([^"']+)["']/i.exec(figHtml);
          const diagramSrc = expandMatch ? expandMatch[1] : '';
          if (OVERVIEW_HINT_RE.test(diagramTitle) || OVERVIEW_HINT_RE.test(diagramSrc)) {
            siteOverviewVisuals.push({ file: htmlFile, line, label: diagramTitle || diagramSrc });
          }
        }
      }
    }

    if (!selfClosing) stack.push(node);
  }

  flushTextWall();
  flushStackedVisuals();

  if (pageFigureCount > VISUAL_LOAD_THRESHOLDS.maxPageFigures) {
    visualLoadFindings.push({
      file: htmlFile,
      line: fourthFigureLine ?? lineOfOffset(scopeStart),
      kind: 'visual-load-too-many-figures',
      element: `单页包含 ${pageFigureCount} 张正文截图（超出 <= ${VISUAL_LOAD_THRESHOLDS.maxPageFigures} 帧建议）`,
      suggestion: `建议每页最多保留 ${VISUAL_LOAD_THRESHOLDS.maxPageFigures} 张关键截图；场景较多时请拆分为独立子页以降低阅读负荷。`,
    });
  }
}

export function parseViewportList(raw) {
  if (raw === undefined || raw === null) return [...DEFAULT_VIEWPORTS];
  if (Array.isArray(raw)) {
    if (!raw.length) throw new TypeError('视口列表不能为空');
    const nums = raw.map((v) => Number(v));
    if (nums.some((n) => !Number.isInteger(n) || n < 240 || n > 7680)) {
      throw new TypeError(`视口宽度必须是 240–7680 之间的整数像素值: ${raw.join(', ')}`);
    }
    return [...new Set(nums)].sort((a, b) => a - b);
  }
  const parts = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new TypeError('--viewports 至少需要一个有效的像素宽度（如 320,390,768,1280）');
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number.parseInt(p, 10) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 240 || n > 7680)) {
    throw new TypeError(`--viewports 包含无效视口宽度（须为 240–7680 整数）: ${raw}`);
  }
  return [...new Set(nums)].sort((a, b) => a - b);
}

function stripPrintMediaAndComments(css) {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let out = '';
  let i = 0;
  const printMediaRe = /@media\s+print\b/gi;
  while (i < withoutComments.length) {
    printMediaRe.lastIndex = i;
    const match = printMediaRe.exec(withoutComments);
    if (!match) {
      out += withoutComments.slice(i);
      break;
    }
    const printIdx = match.index;
    out += withoutComments.slice(i, printIdx);
    const openBrace = withoutComments.indexOf('{', printIdx);
    if (openBrace === -1) break;
    let depth = 1;
    let cursor = openBrace + 1;
    while (cursor < withoutComments.length && depth > 0) {
      if (withoutComments[cursor] === '{') depth += 1;
      else if (withoutComments[cursor] === '}') depth -= 1;
      cursor += 1;
    }
    i = cursor;
  }
  return out;
}

function recordRuleTokens(selectorsText, bodyText, bucket) {
  const hasScroll = /\boverflow(?:-x)?\s*:\s*(?:auto|scroll)\b/i.test(bodyText);
  const hasFluid = /\bmax-width\s*:\s*100%/i.test(bodyText);
  const hasWrap = /\bwhite-space\s*:\s*(?:pre-wrap|break-spaces|normal)\b/i.test(bodyText);
  if (!hasScroll && !hasFluid && !hasWrap) return;
  for (const rawSel of selectorsText.split(',')) {
    const sel = rawSel.trim();
    if (!sel) continue;
    const subject = sel.split(/\s*[>+~]\s*|\s+/).at(-1)?.trim();
    if (!subject || subject.includes(':') || subject.includes('[') || subject.includes('*')) continue;
    if (!/^(?:[a-z][a-z0-9]*)?(?:\.[A-Za-z0-9_-]+)+$/i.test(subject) && !/^[a-z][a-z0-9]*$/i.test(subject)) {
      continue;
    }
    const classes = [...subject.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
    if (classes.length > 0) {
      for (const cls of classes) {
        if (hasScroll) bucket.scrollClasses.add(cls);
        if (hasFluid) bucket.fluidClasses.add(cls);
        if (hasWrap) bucket.wrapClasses.add(cls);
      }
    } else {
      const tag = subject.toLowerCase();
      if (hasScroll) bucket.scrollTags.add(tag);
      if (hasFluid) bucket.fluidTags.add(tag);
      if (hasWrap) bucket.wrapTags.add(tag);
    }
  }
}

export function analyzeStylesheet(cssText) {
  const bucket = {
    scrollClasses: new Set(),
    scrollTags: new Set(),
    fluidClasses: new Set(),
    fluidTags: new Set(),
    wrapClasses: new Set(),
    wrapTags: new Set(),
  };
  const screenCss = stripPrintMediaAndComments(cssText);
  // 提取顶层及非 print 块内的单选择器保护规则
  const flattened = screenCss.replace(/@media[^{]+\{/gi, '').replace(/\}/g, '}\n');
  for (const match of flattened.matchAll(/([^{}\n][^{}]*?)\{([^{}]*)\}/g)) {
    recordRuleTokens(match[1], match[2], bucket);
  }
  return bucket;
}

function mergeCssBuckets(buckets) {
  const merged = analyzeStylesheet('');
  for (const b of buckets) {
    for (const key of Object.keys(merged)) {
      b[key].forEach((item) => merged[key].add(item));
    }
  }
  return merged;
}

function parseAttributes(tagToken) {
  const attrs = new Map();
  const body = tagToken.replace(/^<\s*\/?\s*[a-z0-9:-]+/i, '').replace(/\/?\s*>$/, '');
  for (const m of body.matchAll(/([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs.set(m[1].toLowerCase(), val);
  }
  return attrs;
}

function parsePxStyle(styleText, prop) {
  if (!styleText) return null;
  const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*(\\d+(?:\\.\\d+)?)px\\b`, 'i');
  const m = re.exec(styleText);
  return m ? Number(m[1]) : null;
}

function parsePxAttr(value) {
  if (!value) return null;
  const m = /^\s*(\d+(?:\.\d+)?)(?:px)?\s*$/i.exec(value);
  return m ? Number(m[1]) : null;
}

function stripTagsToText(htmlFragment) {
  return htmlFragment
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, 'x');
}

function estimateLinePx(text, cjkPx = 14, asciiPx = 8) {
  let width = 0;
  for (const ch of text) {
    width += ch.codePointAt(0) > 0x7f ? cjkPx : asciiPx;
  }
  return Math.ceil(width);
}

function nodeHasScroll(node, css) {
  const st = node.style;
  if (/\boverflow(?:-x)?\s*:\s*visible\b/i.test(st)) return false;
  if (/\boverflow(?:-x)?\s*:\s*(?:auto|scroll)\b/i.test(st)) return true;
  if (css.scrollTags.has(node.tag)) return true;
  return node.classes.some((c) => css.scrollClasses.has(c));
}

function nodeHasFluidWidth(node, css) {
  const st = node.style;
  if (/\bmax-width\s*:\s*none\b/i.test(st)) return false;
  if (/\bmax-width\s*:\s*(?:100%|min\()/i.test(st) || /\bwidth\s*:\s*min\([^)]*100/i.test(st)) return true;
  if (css.fluidTags.has(node.tag)) return true;
  return node.classes.some((c) => css.fluidClasses.has(c));
}

function nodeHasPreWrap(node, css) {
  const st = node.style;
  if (/\bwhite-space\s*:\s*(?:pre|nowrap)\b/i.test(st)) return false;
  if (/\bwhite-space\s*:\s*(?:pre-wrap|break-spaces|normal)\b/i.test(st)) return true;
  if (css.wrapTags.has(node.tag)) return true;
  return node.classes.some((c) => css.wrapClasses.has(c));
}

function matchingCloseIndex(html, startAfterOpen, tagName) {
  const re = new RegExp(`<\\s*(\\/?)\\s*${tagName}\\b[^>]*>`, 'gi');
  re.lastIndex = startAfterOpen;
  let depth = 1;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[1] === '/') depth -= 1;
    else if (!/\/\s*>$/.test(m[0])) depth += 1;
    if (depth === 0) return m.index;
  }
  return html.length;
}

function estimateTableWidth(innerHtml) {
  let maxCols = 0;
  let maxRowPx = 0;
  for (const rowMatch of innerHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...rowMatch[1].matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)];
    maxCols = Math.max(maxCols, cells.length);
    const rowPx = cells.reduce((sum, cell) => sum + Math.max(88, estimateLinePx(stripTagsToText(cell[1]).trim()) + 28), 0);
    maxRowPx = Math.max(maxRowPx, rowPx);
  }
  return { colCount: maxCols, estimatedPx: Math.max(maxCols * 110, maxRowPx) };
}

function estimatePreWidth(innerHtml) {
  const lines = stripTagsToText(innerHtml).split(/\r?\n/);
  const maxPx = lines.reduce((acc, line) => Math.max(acc, estimateLinePx(line, 13, 7.8)), 0);
  return maxPx + 32;
}

function maskScriptsAndComments(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => m.replace(/[^\n]/g, ' '));
}

async function loadPageCss(targetDir, pagePath, rawHtml, cache) {
  const buckets = [];
  for (const styleMatch of rawHtml.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    buckets.push(analyzeStylesheet(styleMatch[1]));
  }
  for (const linkMatch of rawHtml.matchAll(/<link\b[^>]*rel\s*=\s*["']stylesheet["'][^>]*>/gi)) {
    const attrs = parseAttributes(linkMatch[0]);
    const href = attrs.get('href');
    if (!href || /^(?:[a-z]+:|\/\/|\/)/i.test(href)) continue;
    const cleanHref = href.split('#', 1)[0].split('?', 1)[0];
    try {
      const cssAbs = await resolveContained(targetDir, relative(targetDir, resolve(dirname(pagePath), cleanHref)));
      const cssRel = relative(targetDir, cssAbs).replaceAll('\\', '/');
      if (!cache.has(cssRel)) {
        const text = await readFileContained(targetDir, cssRel, { encoding: 'utf8' });
        cache.set(cssRel, analyzeStylesheet(text));
      }
      buckets.push(cache.get(cssRel));
    } catch {
      // 缺失或越界 CSS 由链接检查器负责报告，此处保持保守无保护假设
    }
  }
  return mergeCssBuckets(buckets);
}

async function readLocalSvgMeta(targetDir, pagePath, srcAttr, svgMetaCache) {
  if (!srcAttr || /^(?:[a-z]+:|\/\/|\/)/i.test(srcAttr)) return { width: null, lightBgPaint: null, rel: null };
  const cleanSrc = srcAttr.split('#', 1)[0].split('?', 1)[0];
  if (extname(cleanSrc).toLowerCase() !== '.svg') return { width: null, lightBgPaint: null, rel: null };
  try {
    const svgAbs = await resolveContained(targetDir, relative(targetDir, resolve(dirname(pagePath), cleanSrc)));
    const svgRel = relative(targetDir, svgAbs).replaceAll('\\', '/');
    if (!svgMetaCache.has(svgRel)) {
      const svgText = await readFileContained(targetDir, svgRel, { encoding: 'utf8' });
      const rootTag = /<svg\b[^>]*>/i.exec(svgText)?.[0];
      const attrs = rootTag ? parseAttributes(rootTag) : new Map();
      const vbParts = (attrs.get('viewbox') || '').trim().split(/[\s,]+/).map(Number);
      const vbWidth = vbParts.length === 4 && Number.isFinite(vbParts[2]) ? vbParts[2] : null;
      const w = parsePxAttr(attrs.get('width')) ?? parsePxStyle(attrs.get('style') || '', 'width');
      const effectiveW = w ?? vbWidth;
      const lightBgPaint = (svgRel === 'assets/mark.svg' || (effectiveW !== null && effectiveW <= 64))
        ? null
        : inspectSvgDarkModeIssue(svgText);
      svgMetaCache.set(svgRel, { width: w, lightBgPaint, rel: svgRel });
    }
    return svgMetaCache.get(svgRel);
  } catch {
    return { width: null, lightBgPaint: null, rel: null };
  }
}

function parseHexBright(hex) {
  const raw = hex.replace(/^#/, '');
  let r;
  let g;
  let b;
  if (raw.length === 3) {
    r = Number.parseInt(raw[0] + raw[0], 16);
    g = Number.parseInt(raw[1] + raw[1], 16);
    b = Number.parseInt(raw[2] + raw[2], 16);
  } else if (raw.length === 6) {
    r = Number.parseInt(raw.slice(0, 2), 16);
    g = Number.parseInt(raw.slice(2, 4), 16);
    b = Number.parseInt(raw.slice(4, 6), 16);
  } else {
    return false;
  }
  return r >= 232 && g >= 236 && b >= 236;
}

function isBrightLightPaint(rawPaint, defsText = '') {
  const paint = String(rawPaint || '').trim();
  if (!paint) return false;
  const lower = paint.toLowerCase();
  if (lower === 'none' || lower === 'transparent' || lower === 'currentcolor' || lower.includes('var(')) {
    return false;
  }
  if (lower === 'white') return true;
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(lower)) return parseHexBright(lower);
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(lower);
  if (rgb) {
    const alpha = rgb[4] !== undefined ? Number(rgb[4]) : 1;
    return alpha >= 0.5 && Number(rgb[1]) >= 232 && Number(rgb[2]) >= 236 && Number(rgb[3]) >= 236;
  }
  const urlMatch = /^url\(\s*['"]?#([A-Za-z0-9_-]+)['"]?\s*\)$/i.exec(paint);
  if (urlMatch && defsText) {
    const gradRe = new RegExp(`<(?:linearGradient|radialGradient)\\b[^>]*\\bid\\s*=\\s*["']${urlMatch[1]}["'][^>]*>([\\s\\S]*?)<\\/(?:linearGradient|radialGradient)>`, 'i');
    const gradMatch = gradRe.exec(defsText);
    if (gradMatch) {
      const stops = [...gradMatch[1].matchAll(/stop-color\s*(?:=\s*["']([^"']+)["']|:\s*([^;"'\s]+))/gi)]
        .map((m) => m[1] || m[2])
        .filter(Boolean);
      return stops.length > 0 && stops.every((c) => isBrightLightPaint(c, ''));
    }
  }
  return false;
}

export function inspectSvgDarkModeIssue(svgText) {
  const clean = String(svgText || '').replace(/<!--[\s\S]*?-->/g, '');
  if (/prefers-color-scheme\s*:\s*dark|data-theme\s*=\s*["']dark["']|\.dark\b|light-dark\(/i.test(clean)) {
    return null;
  }
  const defsText = [...clean.matchAll(/<defs\b[^>]*>([\s\S]*?)<\/defs>/gi)].map((m) => m[1]).join('\n');
  const body = clean
    .replace(/<defs\b[^>]*>[\s\S]*?<\/defs>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  const firstRect = /<rect\b[^>]*>/i.exec(body)?.[0];
  if (!firstRect) return null;
  const attrs = parseAttributes(firstRect);
  const styleText = attrs.get('style') || '';
  const wAttr = attrs.get('width') || '';
  const hAttr = attrs.get('height') || '';
  const numW = parsePxAttr(wAttr);
  const numH = parsePxAttr(hAttr);
  if ((numW !== null && numW < 120 && !wAttr.endsWith('%')) || (numH !== null && numH < 64 && !hAttr.endsWith('%'))) {
    return null;
  }
  const fillOpacity = Number(attrs.get('fill-opacity') ?? (/fill-opacity\s*:\s*([0-9.]+)/i.exec(styleText)?.[1] ?? '1'));
  if (Number.isFinite(fillOpacity) && fillOpacity < 0.35) return null;
  const fillVal = attrs.get('fill') || (/fill\s*:\s*([^;]+)/i.exec(styleText)?.[1]?.trim() ?? '');
  return isBrightLightPaint(fillVal, defsText) ? fillVal : null;
}

export async function checkLayoutOverflow({
  targetRoot,
  pageIds,
  viewports = DEFAULT_VIEWPORTS,
  strictVisualLoad = false,
} = {}) {
  const targetDir = await realpath(resolve(targetRoot));
  const vpList = parseViewportList(viewports);
  const cssCache = new Map();
  const svgMetaCache = new Map();
  const pngDimCache = new Map();
  const findings = [];
  const visualLoadFindings = [];
  const siteOverviewVisuals = [];
  const htmlFiles = pageIds.map((id) => (id.endsWith('.html') ? id : `${id}.html`));

  for (const htmlFile of htmlFiles) {
    await resolveContained(targetDir, htmlFile);
    const rawHtml = await readFileContained(targetDir, htmlFile, { encoding: 'utf8' });
    const pagePath = resolve(targetDir, htmlFile);
    const css = await loadPageCss(targetDir, pagePath, rawHtml, cssCache);
    const masked = maskScriptsAndComments(rawHtml);

    const lineStarts = [0];
    for (let idx = 0; idx < masked.length; idx += 1) {
      if (masked[idx] === '\n') lineStarts.push(idx + 1);
    }
    const lineOfOffset = (offset) => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (lineStarts[mid] <= offset) lo = mid + 1;
        else hi = mid - 1;
      }
      return Math.max(1, hi + 1);
    };

    const stack = [];
    const tagRe = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)\b[^>]*>/g;
    let m;
    while ((m = tagRe.exec(masked)) !== null) {
      const token = m[0];
      const closing = m[1] === '/';
      const tag = m[2].toLowerCase();
      if (closing) {
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].tag === tag) {
            stack.length = k;
            break;
          }
        }
        continue;
      }

      const attrs = parseAttributes(token);
      const classes = (attrs.get('class') || '').split(/\s+/).filter(Boolean);
      const style = attrs.get('style') || '';
      const line = lineOfOffset(m.index);
      const selfClosing = /\/\s*>$/.test(token) || VOID_TAGS.has(tag);
      const node = { tag, line, classes, style, attrs };
      const ancestorScrolled = stack.some((anc) => nodeHasScroll(anc, css));
      const selfScrolled = nodeHasScroll(node, css);

      if (tag === 'table') {
        const closeIdx = matchingCloseIndex(masked, m.index + token.length, 'table');
        const { colCount, estimatedPx } = estimateTableWidth(masked.slice(m.index + token.length, closeIdx));
        const inlineFixed = parsePxStyle(style, 'width') ?? parsePxStyle(style, 'min-width') ?? parsePxAttr(attrs.get('width'));
        const requiredPx = Math.max(estimatedPx, inlineFixed || 0);
        if (!ancestorScrolled && !selfScrolled) {
          const hitVps = vpList.filter((vp) => requiredPx > vp - 24);
          if (hitVps.length) {
            findings.push({
              file: htmlFile,
              line,
              kind: 'unwrapped-wide-table',
              element: `<table>（${colCount} 列，估算宽 ${requiredPx}px）`,
              viewports: hitVps,
              suggestion: '请在外层包裹横向滚动容器（如 <div class="table-scroll"> 并设置 max-width: 100%; overflow-x: auto），避免窄屏撑破正文。',
            });
          }
        }
      } else if (tag === 'pre') {
        const closeIdx = matchingCloseIndex(masked, m.index + token.length, 'pre');
        const estimatedPx = estimatePreWidth(masked.slice(m.index + token.length, closeIdx));
        const inlineFixed = parsePxStyle(style, 'width') ?? parsePxStyle(style, 'min-width');
        const hasWrap = nodeHasPreWrap(node, css);
        const fluidOk = inlineFixed === null || nodeHasFluidWidth(node, css);
        if ((!ancestorScrolled && !selfScrolled && !hasWrap) || !fluidOk) {
          const requiredPx = Math.max(estimatedPx, inlineFixed || 0);
          const hitVps = vpList.filter((vp) => requiredPx > vp - 24);
          if (hitVps.length) {
            findings.push({
              file: htmlFile,
              line,
              kind: 'unbounded-code-block',
              element: `<pre>（估算宽 ${requiredPx}px）`,
              viewports: hitVps,
              suggestion: '请为 <pre> 保留 max-width: 100%; overflow-x: auto，或对提示词文本启用 white-space: pre-wrap; overflow-wrap: anywhere。',
            });
          }
        }
      } else if (tag === 'img' || tag === 'svg') {
        const attrW = parsePxAttr(attrs.get('width'));
        const styleW = parsePxStyle(style, 'width') ?? parsePxStyle(style, 'min-width');
        const svgMeta = tag === 'img'
          ? await readLocalSvgMeta(targetDir, pagePath, attrs.get('src'), svgMetaCache)
          : { width: null, lightBgPaint: null, rel: null };
        const pxWidth = styleW ?? attrW ?? svgMeta.width;
        const decorativeSmall = (attrs.get('aria-hidden') === 'true' && (pxWidth === null || pxWidth <= 64))
          || (pxWidth !== null && pxWidth <= 64);
        if (!decorativeSmall) {
          let lightBgPaint = svgMeta.lightBgPaint;
          if (tag === 'svg') {
            const closeSvgIdx = matchingCloseIndex(rawHtml, m.index + token.length, 'svg');
            lightBgPaint = inspectSvgDarkModeIssue(rawHtml.slice(m.index, closeSvgIdx));
          }
          if (lightBgPaint) {
            findings.push({
              file: htmlFile,
              line,
              kind: 'svg-hardcoded-light-bg',
              element: tag === 'img'
                ? `<img src="${svgMeta.rel || attrs.get('src')}">（SVG 根背景硬编码浅亮底色 ${lightBgPaint}，缺少深色模式适配）`
                : `<svg>（根背景硬编码浅亮底色 ${lightBgPaint}，缺少深色模式适配）`,
              viewports: vpList,
              suggestion: '请将 SVG 根背景改为透明/半透明，或在 SVG <style> 中补充 @media (prefers-color-scheme: dark) 与 CSS 变量深色配色，杜绝深色模式下出现刺眼纯白方块。',
            });
          }
        }
        if (!decorativeSmall && pxWidth !== null && pxWidth > 64 && !ancestorScrolled) {
          const fluid = nodeHasFluidWidth(node, css) && parsePxStyle(style, 'min-width') === null && !(styleW !== null && !/\bmax-width\s*:\s*100%/i.test(style));
          const missingViewBox = tag === 'svg' && !attrs.has('viewbox');
          if (!fluid || missingViewBox) {
            const hitVps = vpList.filter((vp) => pxWidth > vp - 24);
            if (hitVps.length) {
              findings.push({
                file: htmlFile,
                line,
                kind: 'unscaled-media',
                element: `<${tag}>（声明宽 ${pxWidth}px${missingViewBox ? '，缺少 viewBox' : ''}）`,
                viewports: hitVps,
                suggestion: tag === 'svg'
                  ? '请为宽 <svg> 补充 viewBox 并设置 max-width: 100%; height: auto，或改为经受保护的 <img> 引用站内 SVG。'
                  : '请确保 <img> 应用 max-width: 100%; height: auto，避免使用未配自适应约束的固定像素宽度。',
              });
            }
          }
        }
      } else if (!ancestorScrolled && !selfScrolled) {
        const fixedW = parsePxStyle(style, 'width');
        const minW = parsePxStyle(style, 'min-width');
        const candidatePx = minW ?? (fixedW !== null && !nodeHasFluidWidth(node, css) ? fixedW : null);
        if (candidatePx !== null) {
          const hitVps = vpList.filter((vp) => candidatePx > vp);
          if (hitVps.length) {
            findings.push({
              file: htmlFile,
              line,
              kind: 'fixed-px-width',
              element: `<${tag}>（固定像素约束 ${candidatePx}px）`,
              viewports: hitVps,
              suggestion: `请将固定像素宽度（${candidatePx}px）改为自适应写法（如 width: min(${candidatePx}px, 100%) 或配合 max-width: 100%）。`,
            });
          }
        }
      }

      if (!selfClosing) stack.push(node);
    }

    await scanPageVisualLoad({
      htmlFile,
      masked,
      lineOfOffset,
      targetDir,
      pagePath,
      pngDimCache,
      visualLoadFindings,
      siteOverviewVisuals,
    });
  }

  if (siteOverviewVisuals.length > VISUAL_LOAD_THRESHOLDS.maxSiteOverviewVisuals) {
    for (const extra of siteOverviewVisuals.slice(VISUAL_LOAD_THRESHOLDS.maxSiteOverviewVisuals)) {
      visualLoadFindings.push({
        file: extra.file,
        line: extra.line,
        kind: 'visual-load-site-overview-count',
        element: `全站总览图数量过多（共 ${siteOverviewVisuals.length} 张，含 "${extra.label}"）`,
        suggestion: '建议全站保留 1 张全局总览图（置于首页），其余功能页改用聚焦局部特写，避免重复总览分散注意力。',
      });
    }
  }

  const viewportSummary = vpList.map((vp) => {
    const hits = findings.filter((f) => f.viewports.includes(vp));
    return { viewport: vp, ok: hits.length === 0, issueCount: hits.length };
  });

  const hardOk = findings.length === 0;
  const ok = strictVisualLoad ? (hardOk && visualLoadFindings.length === 0) : hardOk;

  return {
    ok,
    pagesChecked: htmlFiles.length,
    viewports: vpList,
    viewportSummary,
    findings,
    visualLoadFindings,
    strictVisualLoad: Boolean(strictVisualLoad),
  };
}

export function formatLayoutOverflowReport(result, repoName = '(site)') {
  const vpText = result.viewportSummary
    .map((item) => `${item.viewport}px:${item.ok ? '通过' : `${item.issueCount}项风险`}`)
    .join(', ');
  const lines = [
    `[render-public-site --check-layout] ${repoName}: 已抽检 ${result.pagesChecked} 个渲染页面（${vpText}）`,
  ];
  const visualWarnings = result.visualLoadFindings || [];
  const strict = Boolean(result.strictVisualLoad);

  if (result.findings.length === 0) {
    lines.push(`[render-public-site --check-layout] ${repoName}: 多视口版面溢出抽检通过`);
  } else {
    lines.push(`[render-public-site --check-layout] ${repoName}: 检出 ${result.findings.length} 处宽元素横向溢出风险:`);
    for (const item of result.findings) {
      lines.push(`  - ${item.file}:L${item.line} [${item.kind}] ${item.element} | 受影响视口: ${item.viewports.map((v) => `${v}px`).join(', ')}`);
      lines.push(`    修复建议: ${item.suggestion}`);
    }
  }

  if (visualWarnings.length > 0) {
    const header = strict
      ? `[render-public-site --check-layout] ${repoName}: 视觉负荷严格模式已阻断（共 ${visualWarnings.length} 项）:`
      : `[render-public-site --check-layout] ${repoName}: 视觉负荷提示（默认非阻断，传入 --strict-visual-load 可升级为硬门禁，共 ${visualWarnings.length} 项）:`;
    lines.push(header);
    for (const item of visualWarnings) {
      lines.push(`  - ${item.file}:L${item.line} [${item.kind}] ${item.element}`);
      lines.push(`    改进建议: ${item.suggestion}`);
    }
  }

  return lines.join('\n');
}
