export type Item = { kind: 'text'; text: string; bold: boolean; center: boolean } | { kind: 'img'; src: string };
export type Row = Item[][];

const entities: Record<string, string> = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const decode = (s: string) => s.replace(/&nbsp;|&amp;|&lt;|&gt;|&quot;|&#39;/g, (m) => entities[m]);

export const isHtml = (b: string) => /^\s*<(p|div|h[1-6]|table|img|ul|ol|section|blockquote)[\s>/]/i.test(b);

function cellItems(html: string): Item[] {
  const imgs: string[] = [];
  const marked = html.replace(/<img\b[^>]*\bsrc="([^"]+)"[^>]*>/gi, (_m, src: string) => {
    imgs.push(src);
    return `</p>\u0001${imgs.length - 1}\u0001</p>`;
  });
  const out: Item[] = [];
  for (const piece of marked.split(/<\/p>|<\/h[1-6]>|<br\s*\/?>|<\/li>|<\/blockquote>/i)) {
    const img = /\u0001(\d+)\u0001/.exec(piece);
    if (img) {
      out.push({ kind: 'img', src: imgs[Number(img[1])] });
      continue;
    }
    const text = decode(piece.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (!text) {
      out.push({ kind: 'text', text: '', bold: false, center: false });
      continue;
    }
    out.push({
      kind: 'text',
      text,
      bold: /<h[1-6][\s>]/i.test(piece) || /^\s*(<[^>]+>\s*)*<(strong|b)>[\s\S]*<\/(strong|b)>\s*(<[^>]+>\s*)*$/i.test(piece),
      center: /text-align:\s*center/i.test(piece),
    });
  }
  return out;
}

export function htmlToRows(html: string): Row[] {
  const rows: Row[] = [];
  const re = /<tr[\s>][\s\S]*?<\/tr>/gi;
  let last = 0;
  const loose = (seg: string) => {
    for (const it of cellItems(seg)) if (it.kind === 'img' || it.text) rows.push([[it]]);
  };
  for (let m = re.exec(html); m; m = re.exec(html)) {
    loose(html.slice(last, m.index));
    const cells = [...m[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => cellItems(c[1]));
    if (cells.length) rows.push(cells);
    last = m.index + m[0].length;
  }
  loose(html.slice(last));
  return rows;
}
