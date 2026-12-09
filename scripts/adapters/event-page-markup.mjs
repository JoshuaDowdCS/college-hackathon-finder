import { parse } from 'parse5';

const ignoredTags = new Set([
  'iframe', 'noembed', 'noscript', 'plaintext', 'style', 'template', 'textarea', 'title', 'xmp',
]);
const boilerplateTags = new Set(['aside', 'footer', 'nav']);
const htmlNamespace = 'http://www.w3.org/1999/xhtml';

export function readEventPageMarkup(markup) {
  if (typeof markup !== 'string' || markup.length > 2_000_000) throw new Error('Invalid campus event page');
  const scripts = [];
  const text = [];
  const pending = [[parse(markup), false, false]];
  let nodes = 0;
  let textLength = 0;
  while (pending.length) {
    if (++nodes > 100_000) throw new Error('Campus event page node limit exceeded');
    const [node, withinBody, boilerplate] = pending.pop();
    if ((node.namespaceURI && node.namespaceURI !== htmlNamespace) || ignoredTags.has(node.tagName)) continue;
    const attributes = node.attrs ?? [];
    if (attributes.some(({ name, value }) =>
      ['hidden', 'inert'].includes(name) ||
      name === 'aria-hidden' && value.toLowerCase() === 'true' ||
      name === 'style' && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(value))) continue;
    if (node.tagName === 'script') {
      if (!attributes.some(attribute => attribute.name === 'src') &&
          attributes.some(({ name, value }) => name === 'type' && value.trim().toLowerCase() === 'application/ld+json')) {
        scripts.push((node.childNodes ?? []).map(child => child.value ?? '').join(''));
      }
      continue;
    }
    if (node.nodeName === '#text' && withinBody && !boilerplate && textLength < 200_000 && node.value.trim()) {
      const value = node.value.slice(0, 200_000 - textLength);
      text.push(value);
      textLength += value.length;
    }
    const children = node.childNodes ?? [];
    for (let i = children.length - 1; i >= 0; i--) pending.push([children[i], withinBody || node.tagName === 'body', boilerplate || boilerplateTags.has(node.tagName)]);
  }
  return { scripts, visibleText: text.join(' ') };
}
