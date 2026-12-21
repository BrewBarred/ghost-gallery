// A tiny, tolerant XML parser and serializer, enough for XMP packets. Works in workers (no DOMParser there).
// Nodes: {type:'el', name, attrs:[[name,value]], children:[]} | {type:'text', text} | {type:'raw', text} (PI, comment, doctype, CDATA kept verbatim)

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function unescapeXml(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e[0] === '#') { const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(cp); } catch (_) { return m; } }
    return ENT[e];
  });
}
export const escapeText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const escapeAttr = (s) => escapeText(s).replace(/"/g, '&quot;');

export function parseXml(src) {
  const root = { type: 'el', name: '#root', attrs: [], children: [] };
  const stack = [root];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { pushText(src.slice(i)); break; }
    if (lt > i) pushText(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) { const e = src.indexOf('-->', lt + 4); const end = e < 0 ? n : e + 3; top().children.push({ type: 'raw', text: src.slice(lt, end) }); i = end; continue; }
    if (src.startsWith('<![CDATA[', lt)) { const e = src.indexOf(']]>', lt); const end = e < 0 ? n : e + 3; top().children.push({ type: 'raw', text: src.slice(lt, end) }); i = end; continue; }
    if (src[lt + 1] === '?' || src[lt + 1] === '!') { const e = src.indexOf('>', lt); const end = e < 0 ? n : e + 1; top().children.push({ type: 'raw', text: src.slice(lt, end) }); i = end; continue; }
    if (src[lt + 1] === '/') {
      const e = src.indexOf('>', lt);
      const name = src.slice(lt + 2, e < 0 ? n : e).trim();
      for (let k = stack.length - 1; k > 0; k--) if (stack[k].name === name) { stack.length = k; break; }
      i = e < 0 ? n : e + 1;
      continue;
    }
    // start tag
    let j = lt + 1;
    while (j < n && !/[\s/>]/.test(src[j])) j++;
    const el = { type: 'el', name: src.slice(lt + 1, j), attrs: [], children: [] };
    for (;;) {
      while (j < n && /\s/.test(src[j])) j++;
      if (j >= n) break;
      if (src[j] === '>') { j++; top().children.push(el); stack.push(el); break; }
      if (src[j] === '/' && src[j + 1] === '>') { j += 2; top().children.push(el); break; }
      let k = j;
      while (k < n && !/[\s=/>]/.test(src[k])) k++;
      const an = src.slice(j, k);
      j = k;
      while (j < n && /\s/.test(src[j])) j++;
      let av = '';
      if (src[j] === '=') {
        j++;
        while (j < n && /\s/.test(src[j])) j++;
        const q = src[j];
        if (q === '"' || q === "'") { const e = src.indexOf(q, j + 1); av = src.slice(j + 1, e < 0 ? n : e); j = e < 0 ? n : e + 1; }
        else { let e = j; while (e < n && !/[\s>]/.test(src[e])) e++; av = src.slice(j, e); j = e; }
      }
      if (an) el.attrs.push([an, unescapeXml(av)]);
      else j++;
    }
    i = j;
  }
  return root;

  function top() { return stack[stack.length - 1]; }
  function pushText(t) { if (t) top().children.push({ type: 'text', text: unescapeXml(t) }); }
}

export function serializeXml(node) {
  if (node.type === 'text') return escapeText(node.text);
  if (node.type === 'raw') return node.text;
  const inner = node.children.map(serializeXml).join('');
  if (node.name === '#root') return inner;
  const attrs = node.attrs.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('');
  return node.children.length ? `<${node.name}${attrs}>${inner}</${node.name}>` : `<${node.name}${attrs}/>`;
}

/** Walk elements depth-first with their in-scope namespace map: fn(el, ns, parent) */
export function walkXml(node, fn, ns = {}, parent = null) {
  if (node.type !== 'el') return;
  let scope = ns;
  if (node.attrs.some(([k]) => k === 'xmlns' || k.startsWith('xmlns:'))) {
    scope = { ...ns };
    for (const [k, v] of node.attrs) if (k === 'xmlns') scope[''] = v; else if (k.startsWith('xmlns:')) scope[k.slice(6)] = v;
  }
  if (node.name !== '#root') fn(node, scope, parent);
  for (const c of node.children.slice()) walkXml(c, fn, scope, node);
}

export function splitName(qname) {
  const i = qname.indexOf(':');
  return i < 0 ? ['', qname] : [qname.slice(0, i), qname.slice(i + 1)];
}
