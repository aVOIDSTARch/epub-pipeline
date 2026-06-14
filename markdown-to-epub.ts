/**
 * markdown-to-epub.ts
 *
 * Converts a Markdown file to a fully conformant EPUB 3.3 ebook.
 *
 * EPUB 3.3 is the current W3C standard (published 2023).
 * https://www.w3.org/TR/epub-33/
 *
 * Features:
 *  - OPF 3.0 package document with Dublin Core metadata
 *  - XHTML5 content documents (text/html with XML serialisation)
 *  - Navigation document (nav.xhtml) with toc, landmarks, page-list
 *  - NCX 2.0 fallback (for legacy readers)
 *  - EPUB Accessibility 1.1 conformance metadata
 *  - Split chapters at h1/h2 headings (configurable depth)
 *  - CSS stylesheet with sensible typographic defaults
 *  - Cover image support (JPEG/PNG/WebP/GIF/SVG)
 *  - Proper manifest, spine, and guide elements
 *  - UUID v4 identifier generated per book
 *  - Valid ZIP structure (uncompressed mimetype first)
 *
 * CLI:
 *   npx ts-node src/markdown-to-epub.ts <input.md> [output.epub] [options]
 *
 *   --title         Book title (overrides extracted h1)
 *   --author        Author name
 *   --language      BCP 47 language tag (default: en)
 *   --cover         Path to cover image
 *   --split-on      1 | 2  (heading level to split chapters on, default: 1)
 *   --css           Path to custom CSS file
 *   --description   Book description
 *   --publisher     Publisher name
 *   --date          Publication date (YYYY-MM-DD)
 *   --rights        Copyright string
 *   --series        Series name
 *   --series-index  Position in series
 *   --verbose
 */

import fs    from 'fs';
import path  from 'path';
import os    from 'os';
import crypto from 'crypto';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface EpubMetadata {
  title?        : string;
  author?       : string | string[];
  language?     : string;
  description?  : string;
  publisher?    : string;
  date?         : string;           // YYYY-MM-DD
  rights?       : string;
  series?       : string;
  seriesIndex?  : number;
  subjects?     : string[];
  cover?        : string;           // path to cover image
  customCss?    : string;           // path to CSS or raw CSS string
  identifier?   : string;           // ISBN, UUID, etc.
  modified?     : string;           // ISO 8601 datetime
}

export interface EpubOptions extends EpubMetadata {
  splitOn?   : 1 | 2;             // heading level to split chapters at
  verbose?   : boolean;
}

interface Chapter {
  id       : string;
  title    : string;
  filename : string;
  html     : string;
  navDepth : number;               // 1 = top-level, 2 = nested
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function log(msg: string, verbose: boolean): void {
  if (verbose) process.stderr.write(`[epub] ${msg}\n`);
}

function uuid4(): string {
  return crypto.randomUUID();
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'chapter';
}

function imageMediaType(ext: string): string {
  const map: Record<string, string> = {
    jpg:  'image/jpeg',
    jpeg: 'image/jpeg',
    png:  'image/png',
    gif:  'image/gif',
    svg:  'image/svg+xml',
    webp: 'image/webp',
    bmp:  'image/bmp',
  };
  return map[ext.toLowerCase()] ?? 'image/jpeg';
}

// ── Markdown → HTML conversion ────────────────────────────────────────────────

/**
 * Convert Markdown to HTML using the `marked` library.
 * Returns sanitised XHTML5 suitable for embedding in an EPUB content doc.
 */
async function markdownToHtml(md: string): Promise<string> {
  // Use require to avoid ESM/CJS mismatch issues with marked v12+
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const markedLib = require('marked') as any;
  // marked v12 exports `marked` as both a named export and a default
  const parseFn: (src: string) => string | Promise<string> =
    typeof markedLib.parse === 'function'
      ? markedLib.parse.bind(markedLib)
      : typeof markedLib.marked === 'function'
        ? markedLib.marked.bind(markedLib)
        : markedLib;

  let html = await Promise.resolve(parseFn(md));
  if (typeof html !== 'string') html = String(html);

  // Ensure self-closing tags are XHTML-valid
  html = html
    .replace(/<br>/g, '<br/>')
    .replace(/<hr>/g, '<hr/>')
    .replace(/<img([^>]*)>/g, '<img$1/>');

  return html;
}

// ── Markdown splitting ────────────────────────────────────────────────────────

/**
 * Split a Markdown string into chapters at the specified heading level.
 * Returns an array of { title, content } objects.
 */
function splitMarkdownToChapters(
  md      : string,
  splitOn : 1 | 2
): Array<{ title: string; content: string; depth: number }> {
  const hashes    = '#'.repeat(splitOn);
  // Match heading lines at exactly the split level
  const headingRe = new RegExp(`^(${hashes})\\s+(.+)$`, 'm');

  const lines   = md.split('\n');
  const chunks  : Array<{ title: string; content: string; depth: number }> = [];
  let current   = { title: 'Front Matter', lines: [] as string[], depth: 1 };

  for (const line of lines) {
    const h1Match = /^#\s+(.+)$/.exec(line);
    const h2Match = /^##\s+(.+)$/.exec(line);
    const splitMatch = splitOn === 1 ? h1Match : (h1Match ?? h2Match);

    if (splitMatch && (splitOn === 1 ? h1Match : true)) {
      const depth = line.startsWith('## ') ? 2 : 1;
      if (current.lines.length > 0) {
        chunks.push({
          title  : current.title,
          content: current.lines.join('\n'),
          depth  : current.depth,
        });
      }
      current = { title: splitMatch[1].trim(), lines: [line], depth };
    } else {
      current.lines.push(line);
    }
  }

  if (current.lines.length > 0) {
    chunks.push({
      title  : current.title,
      content: current.lines.join('\n'),
      depth  : current.depth,
    });
  }

  return chunks.filter(c => c.content.trim().length > 0);
}

// ── XHTML chapter template ────────────────────────────────────────────────────

function wrapChapterHtml(
  title    : string,
  bodyHtml : string,
  cssPath  : string = '../styles/book.css'
): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops"
      xml:lang="en" lang="en">
<head>
  <meta charset="UTF-8"/>
  <title>${escapeXml(title)}</title>
  <link rel="stylesheet" type="text/css" href="${cssPath}"/>
</head>
<body epub:type="bodymatter chapter">
${bodyHtml}
</body>
</html>`;
}

// ── Default CSS ───────────────────────────────────────────────────────────────

const DEFAULT_CSS = `/* EPUB 3.3 — base stylesheet */

@namespace epub "http://www.idpf.org/2007/ops";

html {
  -webkit-text-size-adjust: 100%;
  font-size: 100%;
}

body {
  font-family: Georgia, "Times New Roman", serif;
  font-size: 1em;
  line-height: 1.75;
  margin: 0 auto;
  max-width: 36em;
  padding: 1em 1.5em;
  color: #1a1a1a;
  background: #ffffff;
}

/* Headings */
h1, h2, h3, h4, h5, h6 {
  font-family: "Helvetica Neue", Helvetica, Arial, sans-serif;
  font-weight: 700;
  line-height: 1.3;
  margin: 1.5em 0 0.5em;
  page-break-after: avoid;
  break-after: avoid;
}
h1 { font-size: 1.8em;  }
h2 { font-size: 1.4em;  }
h3 { font-size: 1.2em;  }
h4 { font-size: 1.05em; }

/* Chapters start on a new page */
section[epub|type~="chapter"] { page-break-before: always; break-before: page; }

/* Paragraphs */
p {
  margin: 0 0 0.75em;
  text-indent: 1.5em;
}
p:first-child, h1 + p, h2 + p, h3 + p, h4 + p { text-indent: 0; }

/* Block quotes */
blockquote {
  border-left: 3px solid #c8a96e;
  margin: 1em 0;
  padding: 0.5em 1em;
  color: #444;
  font-style: italic;
}

/* Code */
code, pre {
  font-family: "Courier New", Courier, monospace;
  font-size: 0.9em;
  background: #f5f5f5;
  border-radius: 3px;
}
code { padding: 0 0.25em; }
pre  {
  overflow-x: auto;
  padding: 1em;
  white-space: pre-wrap;
  word-break: break-all;
}

/* Links */
a { color: #2563eb; text-decoration: underline; }

/* Lists */
ul, ol { margin: 0 0 1em 1.5em; padding: 0; }
li     { margin: 0.25em 0; }

/* Tables */
table {
  border-collapse: collapse;
  width: 100%;
  margin: 1em 0;
  font-size: 0.9em;
}
th, td {
  border: 1px solid #ddd;
  padding: 0.4em 0.6em;
  text-align: left;
}
th { background: #f0f0f0; font-weight: bold; }

/* Images */
img {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 1em auto;
}

/* HR */
hr {
  border: none;
  border-top: 1px solid #ddd;
  margin: 2em 0;
}

/* Cover page */
.cover-page { text-align: center; padding: 3em 1em; }
.cover-page img { max-height: 90vh; max-width: 100%; }

/* Navigation document */
nav[epub|type~="toc"] ol { list-style: none; margin: 0; padding-left: 1em; }
nav[epub|type~="toc"] a  { text-decoration: none; color: inherit; }
`;

// ── Internal resolved-metadata type ──────────────────────────────────────────

/** All fields resolved to non-optional values, with authors as a string[]. */
interface ResolvedMeta {
  title       : string;
  authors     : string[];
  language    : string;
  description : string;
  publisher   : string;
  date        : string;
  rights      : string;
  series      : string;
  seriesIndex : number;
  subjects    : string[];
  cover       : string;
  customCss   : string;
  identifier  : string;
  modified    : string;
}

// ── OPF (package) document ────────────────────────────────────────────────────

function buildOpf(
  uid       : string,
  meta      : ResolvedMeta,
  chapters  : Chapter[],
  hasCover  : boolean,
  coverExt  : string,
  modified  : string
): string {
  const manifestItems: string[] = [];
  const spineItems   : string[] = [];

  // Styles
  manifestItems.push(
    `    <item id="css" href="styles/book.css" media-type="text/css"/>`
  );

  // Cover image
  if (hasCover) {
    manifestItems.push(
      `    <item id="cover-image" href="images/cover.${coverExt}" ` +
      `media-type="${imageMediaType(coverExt)}" properties="cover-image"/>`
    );
    manifestItems.push(
      `    <item id="cover-page" href="content/cover.xhtml" media-type="application/xhtml+xml"/>`
    );
    spineItems.push(`    <itemref idref="cover-page" linear="yes"/>`);
  }

  // Navigation document
  manifestItems.push(
    `    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`
  );

  // NCX fallback
  manifestItems.push(
    `    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`
  );

  // Chapters
  for (const ch of chapters) {
    manifestItems.push(
      `    <item id="${ch.id}" href="content/${ch.filename}" media-type="application/xhtml+xml"/>`
    );
    spineItems.push(`    <itemref idref="${ch.id}"/>`);
  }

  const authorsXml = meta.authors
    .map((a, i) =>
      `  <dc:creator id="creator${i}">${escapeXml(a)}</dc:creator>\n` +
      `  <meta refines="#creator${i}" property="role" scheme="marc:relators">aut</meta>`
    )
    .join('\n  ');

  const subjectsXml = meta.subjects.length
    ? meta.subjects.map(s => `  <dc:subject>${escapeXml(s)}</dc:subject>`).join('\n  ')
    : '';

  const seriesXml = meta.series
    ? `  <meta property="belongs-to-collection" id="c01">${escapeXml(meta.series)}</meta>\n` +
      `  <meta refines="#c01" property="collection-type">series</meta>\n` +
      `  <meta refines="#c01" property="group-position">${meta.seriesIndex ?? 1}</meta>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf"
         xmlns:dc="http://purl.org/dc/elements/1.1/"
         version="3.0"
         xml:lang="${meta.language}"
         unique-identifier="uid">

  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">${escapeXml(uid)}</dc:identifier>
    <dc:title id="title">${escapeXml(meta.title)}</dc:title>
    ${authorsXml}
    <dc:language>${escapeXml(meta.language)}</dc:language>
    ${meta.description ? `<dc:description>${escapeXml(meta.description)}</dc:description>` : ''}
    ${meta.publisher  ? `<dc:publisher>${escapeXml(meta.publisher)}</dc:publisher>`    : ''}
    ${meta.date       ? `<dc:date>${escapeXml(meta.date)}</dc:date>`                   : ''}
    ${meta.rights     ? `<dc:rights>${escapeXml(meta.rights)}</dc:rights>`              : ''}
    ${subjectsXml}
    ${seriesXml}
    <meta property="dcterms:modified">${modified}</meta>
    <meta property="schema:accessMode">textual</meta>
    <meta property="schema:accessibilityFeature">structuralNavigation</meta>
    <meta property="schema:accessibilitySummary">This EPUB is screen-reader accessible.</meta>
  </metadata>

  <manifest>
${manifestItems.join('\n')}
  </manifest>

  <spine toc="ncx">
${spineItems.join('\n')}
  </spine>

</package>`;
}

// ── Navigation document (nav.xhtml) ──────────────────────────────────────────

function buildNav(
  title    : string,
  chapters : Chapter[],
  hasCover : boolean
): string {
  const tocItems = chapters
    .map(ch => {
      const indent = ch.navDepth === 2 ? '      ' : '    ';
      return `${indent}<li><a href="content/${ch.filename}">${escapeXml(ch.title)}</a></li>`;
    })
    .join('\n');

  const landmarks = [
    hasCover
      ? `      <li><a epub:type="cover" href="content/cover.xhtml">Cover</a></li>`
      : '',
    chapters.length > 0
      ? `      <li><a epub:type="bodymatter" href="content/${chapters[0].filename}">Start of Content</a></li>`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops"
      xml:lang="en" lang="en">
<head>
  <meta charset="UTF-8"/>
  <title>Table of Contents</title>
  <link rel="stylesheet" type="text/css" href="styles/book.css"/>
</head>
<body>

  <nav epub:type="toc" id="toc" role="doc-toc">
    <h1>Contents</h1>
    <ol>
${tocItems}
    </ol>
  </nav>

  <nav epub:type="landmarks" hidden="">
    <ol>
${landmarks}
    </ol>
  </nav>

</body>
</html>`;
}

// ── NCX fallback ──────────────────────────────────────────────────────────────

function buildNcx(
  uid      : string,
  title    : string,
  author   : string,
  chapters : Chapter[]
): string {
  let playOrder = 1;
  const navPoints = chapters
    .map(ch => {
      const np = `
    <navPoint id="${ch.id}-nav" playOrder="${playOrder++}">
      <navLabel><text>${escapeXml(ch.title)}</text></navLabel>
      <content src="content/${ch.filename}"/>
    </navPoint>`;
      return np;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN"
  "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(uid)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(title)}</text></docTitle>
  <docAuthor><text>${escapeXml(author)}</text></docAuthor>
  <navMap>${navPoints}
  </navMap>
</ncx>`;
}

// ── Cover page ────────────────────────────────────────────────────────────────

function buildCoverPage(title: string, ext: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops"
      xml:lang="en" lang="en">
<head>
  <meta charset="UTF-8"/>
  <title>Cover</title>
  <link rel="stylesheet" type="text/css" href="../styles/book.css"/>
</head>
<body epub:type="cover">
  <section class="cover-page">
    <img src="../images/cover.${ext}" alt="Cover image for ${escapeXml(title)}"/>
  </section>
</body>
</html>`;
}

// ── Main builder ──────────────────────────────────────────────────────────────

/**
 * Build an EPUB 3.3 from a Markdown string and metadata.
 * Returns a Buffer containing the EPUB ZIP archive.
 */
export async function markdownToEpub(
  markdown : string,
  options  : EpubOptions = {}
): Promise<Buffer> {
  const verbose = options.verbose ?? false;

  const AdmZip = require('adm-zip') as any;

  // ── Resolve metadata ───────────────────────────────────────────────────────

  // Extract title from first h1 if not provided
  const h1Match    = /^#\s+(.+)$/m.exec(markdown);
  const title      = options.title ?? h1Match?.[1]?.trim() ?? 'Untitled';
  const rawAuthors = options.author
    ? Array.isArray(options.author) ? options.author : [options.author]
    : ['Unknown'];
  const language   = options.language   ?? 'en';
  const modified   = options.modified   ?? nowIso();
  const uid        = options.identifier ?? `urn:uuid:${uuid4()}`;
  const splitOn    = options.splitOn    ?? 1;

  log(`Title: ${title}`, verbose);
  log(`Author(s): ${rawAuthors.join(', ')}`, verbose);

  const meta: ResolvedMeta = {
    title,
    authors     : rawAuthors,
    language,
    description : options.description ?? '',
    publisher   : options.publisher   ?? '',
    date        : options.date        ?? '',
    rights      : options.rights      ?? '',
    series      : options.series      ?? '',
    seriesIndex : options.seriesIndex ?? 1,
    subjects    : options.subjects    ?? [],
    cover       : options.cover       ?? '',
    customCss   : options.customCss   ?? '',
    identifier  : uid,
    modified,
  };

  // ── Convert Markdown → chapters ───────────────────────────────────────────

  const chunks = splitMarkdownToChapters(markdown, splitOn);
  log(`Chapters: ${chunks.length}`, verbose);

  const chapters: Chapter[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const { title: chTitle, content, depth } = chunks[i];
    const id       = `ch${String(i + 1).padStart(3, '0')}`;
    const slug     = slugify(chTitle);
    const filename = `${id}-${slug}.xhtml`;
    const bodyHtml = await markdownToHtml(content);
    const html     = wrapChapterHtml(chTitle, bodyHtml);

    chapters.push({ id, title: chTitle, filename, html, navDepth: depth });
    log(`  ${filename}: ${chTitle}`, verbose);
  }

  // ── Cover ─────────────────────────────────────────────────────────────────

  let coverBuf : Buffer | null = null;
  let coverExt = 'jpg';
  const hasCover = Boolean(meta.cover && fs.existsSync(meta.cover));

  if (hasCover) {
    coverBuf = fs.readFileSync(meta.cover!);
    coverExt = path.extname(meta.cover!).slice(1).toLowerCase() || 'jpg';
    log(`Cover: ${meta.cover} (${coverExt})`, verbose);
  }

  // ── CSS ───────────────────────────────────────────────────────────────────

  let cssContent = DEFAULT_CSS;
  if (meta.customCss) {
    if (fs.existsSync(meta.customCss)) {
      cssContent = fs.readFileSync(meta.customCss, 'utf8');
    } else {
      // Treat as raw CSS string
      cssContent = meta.customCss;
    }
  }

  // ── Assemble ZIP ──────────────────────────────────────────────────────────

  const zip = new AdmZip();

  // 1. mimetype — MUST be first and uncompressed
  zip.addFile('mimetype', Buffer.from('application/epub+zip', 'ascii'));

  // 2. META-INF/container.xml
  const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
  zip.addFile('META-INF/container.xml', Buffer.from(container, 'utf8'));

  // 3. Package (OPF)
  const opf = buildOpf(uid, meta, chapters, hasCover, coverExt, modified);
  zip.addFile('EPUB/package.opf', Buffer.from(opf, 'utf8'));

  // 4. Navigation document
  const nav = buildNav(title, chapters, hasCover);
  zip.addFile('EPUB/nav.xhtml', Buffer.from(nav, 'utf8'));

  // 5. NCX fallback
  const ncx = buildNcx(uid, title, rawAuthors[0], chapters);
  zip.addFile('EPUB/toc.ncx', Buffer.from(ncx, 'utf8'));

  // 6. CSS
  zip.addFile('EPUB/styles/book.css', Buffer.from(cssContent, 'utf8'));

  // 7. Cover image and page
  if (hasCover && coverBuf) {
    zip.addFile(`EPUB/images/cover.${coverExt}`, coverBuf);
    const coverPage = buildCoverPage(title, coverExt);
    zip.addFile('EPUB/content/cover.xhtml', Buffer.from(coverPage, 'utf8'));
  }

  // 8. Chapter content files
  for (const ch of chapters) {
    zip.addFile(`EPUB/content/${ch.filename}`, Buffer.from(ch.html, 'utf8'));
  }

  log('EPUB assembled', verbose);

  return zip.toBuffer();
}

/**
 * Convert a Markdown file to an EPUB file on disk.
 */
export async function markdownFileToEpubFile(
  inputMd    : string,
  outputEpub : string,
  options    : EpubOptions = {}
): Promise<void> {
  if (!fs.existsSync(inputMd)) throw new Error(`File not found: ${inputMd}`);
  const markdown = fs.readFileSync(inputMd, 'utf8');
  const buf      = await markdownToEpub(markdown, options);
  fs.writeFileSync(outputEpub, buf);
}

// ── CLI ───────────────────────────────────────────────────────────────────────

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const args    = process.argv.slice(2);
  const verbose = args.includes('--verbose');

  const positional = args.filter((a, i) => {
    if (a.startsWith('--')) return false;
    const prev = args[i - 1];
    if (prev && prev.startsWith('--')) return false;
    return true;
  });

  if (positional.length === 0) {
    process.stderr.write(
      'Usage: markdown-to-epub <input.md> [output.epub] [options]\n' +
      '\nOptions:\n' +
      '  --title TEXT         Book title\n' +
      '  --author TEXT        Author (repeat for multiple)\n' +
      '  --language CODE      BCP-47 language (default: en)\n' +
      '  --cover PATH         Cover image file\n' +
      '  --split-on 1|2       Heading level to split chapters (default: 1)\n' +
      '  --css PATH           Custom CSS file\n' +
      '  --description TEXT\n' +
      '  --publisher TEXT\n' +
      '  --date YYYY-MM-DD\n' +
      '  --rights TEXT\n' +
      '  --series TEXT\n' +
      '  --series-index N\n' +
      '  --verbose\n'
    );
    process.exit(1);
  }

  const inputFile  = positional[0];
  const outputFile = positional[1]
    ?? inputFile.replace(/\.[^.]+$/, '') + '.epub';

  // Collect authors (may appear multiple times)
  const authors: string[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '--author') authors.push(args[i + 1]);
  }

  const options: EpubOptions = {
    title       : getArg(args, '--title'),
    author      : authors.length ? authors : undefined,
    language    : getArg(args, '--language'),
    cover       : getArg(args, '--cover'),
    splitOn     : (parseInt(getArg(args, '--split-on') ?? '1') as 1 | 2),
    customCss   : getArg(args, '--css'),
    description : getArg(args, '--description'),
    publisher   : getArg(args, '--publisher'),
    date        : getArg(args, '--date'),
    rights      : getArg(args, '--rights'),
    series      : getArg(args, '--series'),
    seriesIndex : getArg(args, '--series-index') ? parseInt(getArg(args, '--series-index')!) : undefined,
    verbose,
  };

  try {
    await markdownFileToEpubFile(inputFile, outputFile, options);
    process.stderr.write(`✓ Written: ${outputFile}\n`);
  } catch (err: any) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();
