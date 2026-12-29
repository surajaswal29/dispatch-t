/** How the editor panel shows a file; plain text files have no kind and open in Monaco. */
export type PreviewKind = 'markdown' | 'image' | 'svg' | 'csv' | 'pdf' | 'video' | 'audio' | 'html' | 'external';

const KINDS: Record<string, PreviewKind> = {
  md: 'markdown',
  markdown: 'markdown',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  ico: 'image',
  bmp: 'image',
  avif: 'image',
  svg: 'svg',
  csv: 'csv',
  tsv: 'csv',
  pdf: 'pdf',
  mp4: 'video',
  mov: 'video',
  m4v: 'video',
  webm: 'video',
  mp3: 'audio',
  wav: 'audio',
  m4a: 'audio',
  aac: 'audio',
  flac: 'audio',
  ogg: 'audio',
  html: 'html',
  htm: 'html',
  xlsx: 'external',
  xls: 'external',
  docx: 'external',
  doc: 'external',
  pptx: 'external',
  ppt: 'external',
  key: 'external',
  pages: 'external',
  numbers: 'external',
  zip: 'external',
  dmg: 'external',
};

/** Kinds that are text underneath, so the header offers Preview / Source. */
export const HAS_SOURCE = new Set<PreviewKind>(['markdown', 'svg', 'csv', 'html']);

export function previewKind(path: string): PreviewKind | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? (KINDS[name.slice(dot + 1).toLowerCase()] ?? null) : null;
}

/**
 * Splits CSV or TSV text into rows. Handles quoted fields with the delimiter, doubled quotes and
 * line breaks inside them, and CRLF line ends. Stops after `maxRows` rows so huge files stay fast.
 */
export function parseCsv(text: string, delimiter: string, maxRows = Infinity): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === delimiter) {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += char;
  }
  if ((field || row.length) && rows.length < maxRows) rows.push([...row, field]);
  return rows;
}

/**
 * The absolute path a relative link or image in a Markdown file at `dir` points to, or null for
 * web addresses, anchors and absolute URLs. Drops `?query` and `#hash`.
 */
export function resolveRelative(dir: string, href: string): string | null {
  if (!href || href.startsWith('#') || /^[a-z][\w+.-]*:/i.test(href)) return null;
  const bare = href.replace(/[?#].*$/, '');
  let clean = bare;
  try {
    clean = decodeURI(bare);
  } catch {}
  const parts = (clean.startsWith('/') ? clean : `${dir}/${clean}`).split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === '..') resolved.pop();
    else if (part && part !== '.') resolved.push(part);
  }
  return `/${resolved.join('/')}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
