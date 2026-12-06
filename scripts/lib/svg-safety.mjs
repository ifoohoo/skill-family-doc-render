// SPDX-License-Identifier: Apache-2.0
// @feature DOC1 @scenario S-01
// 对项目内容 SVG 做保守的主动内容检查；模板自带图标不走此入口。

export class SvgSafetyError extends TypeError {
  constructor(path, message) {
    super(`unsafe SVG ${path}: ${message}`);
  }
}

const reject = (path, message) => { throw new SvgSafetyError(path, message); };

function decodeCssEscapes(value) {
  return value
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_match, digits) => {
      const codePoint = Number.parseInt(digits, 16);
      return codePoint === 0 || codePoint > 0x10ffff ? '\uFFFD' : String.fromCodePoint(codePoint);
    })
    .replace(/\\([^\r\n\f])/g, '$1');
}

export function assertSafeSvg(text, path) {
  if (typeof text !== 'string' || !text.trim()) reject(path, 'file must be nonempty UTF-8 text（SVG 文件须为非空 UTF-8 文本）');
  if (text.includes('\u0000')) reject(path, 'NUL is not allowed（不允许包含空字符）');
  const trimmed = text
    .replace(/^\s*(?:<\?xml\s[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*/i, '')
    .replace(/(?:\s*<!--[\s\S]*?-->)*\s*$/i, '');
  if (!/^<svg(?:\s|>|\/?>)/i.test(trimmed)) {
    reject(path, 'root element must be svg（根元素必须为 <svg>）');
  }
  if (!/(?:<\/svg>|<svg\b[^>]*\/>)$/i.test(trimmed)) {
    reject(path, 'root svg must close cleanly with no trailing content（<svg> 根元素必须完整闭合且不得包含尾部多余内容）');
  }
  const withoutComments = trimmed.replace(/<!--[\s\S]*?-->/g, '');
  // Reject multiple <svg> roots or trailing content after first closing </svg>
  const closeIdx = withoutComments.search(/<\/svg\s*>/i);
  if (closeIdx !== -1) {
    const afterClose = withoutComments.slice(closeIdx).replace(/^<\/svg\s*>/i, '').trim();
    if (afterClose.length > 0) {
      reject(path, 'trailing content after </svg> is not allowed（</svg> 之后不允许存在多余内容）');
    }
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) reject(path, 'DTD and entity declarations are not allowed（禁止包含 DOCTYPE 或 ENTITY 声明）');
  if (/<\/?(?:[A-Za-z_][\w.-]*:)?(?:script|foreignObject|iframe|object|embed|meta|form|base|link|body|html|head|p|div|img|video|audio|input|button|textarea|select|details|math|template|noscript|animate|set)(?=[\s/>])/i.test(withoutComments)) {
    reject(path, 'script, foreignObject, SMIL animation, or HTML breakout elements are not allowed（禁止包含脚本、foreignObject、SMIL 动画或 HTML 跳出元素）');
  }
  if (/[\s/](?:[A-Za-z_][\w.-]*:)?on[a-z0-9_.:-]*\s*=/i.test(withoutComments)) {
    reject(path, 'event attributes are not allowed（禁止包含 on* 事件属性）');
  }
  if (/<[A-Za-z_][\w.:-]*\/(?!>)/i.test(withoutComments)) {
    reject(path, 'slash-separated tag attributes are not allowed（禁止使用斜杠分隔的标签属性）');
  }
  if (/[\s/](?:[A-Za-z_][\w.-]*:)?(?:srcdoc|formaction)\s*=/i.test(withoutComments)) {
    reject(path, 'srcdoc and formaction attributes are not allowed（禁止包含 srcdoc 或 formaction 属性）');
  }
  if (/<\?(?!xml\s)[\s\S]*?\?>/i.test(text)) reject(path, 'processing instructions are not allowed（禁止非 XML 处理指令）');
  if (/\b(?:href|xlink:href|src)\s*=\s*(["'])(?!#)[\s\S]*?\1/i.test(withoutComments)) {
    reject(path, 'external resource references are not allowed（禁止引用外部资源，仅允许 #本地片段引用）');
  }
  if (/\b(?:href|xlink:href|src)\s*=\s*[^\s"'=<>`]+/i.test(withoutComments)) {
    reject(path, 'resource references must be quoted local fragments（资源引用须使用带引号的 #本地片段）');
  }
  if (/\b(?:javascript|vbscript)\s*:/i.test(withoutComments)) {
    reject(path, 'script URL schemes are not allowed（禁止包含 javascript:/vbscript: 协议）');
  }
  for (const styleMatch of withoutComments.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    const cssRaw = styleMatch[1].replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '');
    if (/[<]/.test(cssRaw) || /<\/style/i.test(cssRaw)) {
      reject(path, 'style blocks cannot contain angle brackets or closing tags（SVG <style> 内不允许包含 < 或闭合标签）');
    }
  }
  const decodedCss = decodeCssEscapes(text);
  if (/@import\b/i.test(decodedCss)) reject(path, 'CSS imports are not allowed（禁止在 SVG 样式中使用 @import）');
  for (const match of decodedCss.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi)) {
    if (!/^#[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(match[2])) reject(path, 'CSS URLs must be local fragments（SVG 样式中的 url() 仅允许引用 #本地片段）');
  }
  return text;
}
