/**
 * parse-to-markdown.ts
 *
 * Universal file → Markdown converter.
 *
 * Supported input formats:
 *   .pdf   — via four separate extraction strategies depending on encoding:
 *              1. pdfjs-dist  (modern, handles CMap fonts, ligatures)
 *              2. pdf-parse   (fast heuristic via PDF.js internals)
 *              3. pdf2json    (form-field aware, good for structured PDFs)
 *              4. raw-stream  (byte-level fallback for encrypted/damaged files)
 *            Strategy is selected automatically, with a --pdf-method override.
 *   .epub  — extracts HTML chapters from the OPF spine, converts to Markdown.
 *   .docx  — mammoth: preserves headings, bold, italic, lists, tables.
 *   .html / .htm — turndown: full DOM-aware conversion.
 *   .rtf   — regex-based RTF stripping, then paragraph reconstruction.
 *   .odt   — unzip → content.xml → DOM → Markdown.
 *   .txt / .md — passthrough with light normalisation.
 *
 * CLI:
 *   npx ts-node src/parse-to-markdown.ts <input> [output.md] [options]
 *
 *   --pdf-method  auto | pdfjs | pdf-parse | pdf2json | raw
 *   --verbose
 *   --encoding    utf8 | latin1 | utf16le | auto   (for .txt / .rtf)
 */

import fs   from 'fs';
import path from 'path';
import os   from 'os';

// ── Types ─────────────────────────────────────────────────────────────────────

export type PdfMethod = 'auto' | 'pdfjs' | 'pdf-parse' | 'pdf2json' | 'raw';

export interface ParseOptions {
  pdfMethod?  : PdfMethod;
  encoding?   : BufferEncoding | 'auto';
  verbose?    : boolean;
}

export interface ParseResult {
  markdown    : string;
  /** Which PDF strategy was ultimately used (pdf only) */
  pdfMethod?  : PdfMethod;
  /** Character count of extracted text */
  charCount   : number;
  warnings    : string[];
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function log(msg: string, verbose: boolean): void {
  if (verbose) process.stderr.write(`[parse] ${msg}\n`);
}

/**
 * Collapse multiple blank lines, trim trailing whitespace per line,
 * and ensure a single trailing newline.
 */
function normalise(text: string): string {
  return text
    .split('\n')
    .map(l => l.trimEnd())
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim() + '\n';
}

/**
 * Detect likely encoding of a Buffer using the `chardet` library.
 * Falls back to 'utf8' if the library is unavailable.
 */
async function detectEncoding(buf: Buffer): Promise<BufferEncoding> {
  try {
    const chardet = await import('chardet');
    const detected = chardet.detect(buf);
    if (!detected) return 'utf8';
    const lower = detected.toLowerCase();
    if (lower.includes('utf-16') || lower.includes('utf16')) return 'utf16le';
    if (lower.includes('latin') || lower.includes('iso-8859')) return 'latin1';
    return 'utf8';
  } catch {
    return 'utf8';
  }
}

// ── PDF strategies ────────────────────────────────────────────────────────────

/**
 * Strategy 1 — pdfjs-dist
 *
 * Best for: modern PDFs with embedded fonts, CMap tables, Unicode mappings.
 * Handles ligatures (ﬁ, ﬂ), right-to-left text, diacritics.
 * Returns concatenated page text with form-feed separators.
 */
async function extractPdfJsDistStrategy(
  buf: Buffer,
  verbose: boolean
): Promise<string> {
  log('PDF strategy: pdfjs-dist', verbose);

  // pdfjs-dist ships as CommonJS with a legacy build
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js') as typeof import('pdfjs-dist');

  // Worker is not needed in Node
  (pdfjsLib as any).GlobalWorkerOptions = (pdfjsLib as any).GlobalWorkerOptions || {};
  (pdfjsLib as any).GlobalWorkerOptions.workerSrc = '';

  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
  const pdf = await loadingTask.promise;
  const pages: string[] = [];

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent({
      includeMarkedContent: true,
    } as any);

    let pageText = '';
    let lastY: number | null = null;

    for (const item of content.items as any[]) {
      if (!item.str) continue;
      // Insert line break when vertical position changes significantly
      if (lastY !== null && Math.abs(item.transform[5] - lastY) > 5) {
        pageText += '\n';
      }
      pageText += item.str;
      if (item.hasEOL) pageText += '\n';
      lastY = item.transform[5];
    }

    pages.push(pageText.trim());
  }

  return pages.join('\n\n---\n\n');
}

/**
 * Strategy 2 — pdf-parse
 *
 * Best for: text-layer PDFs where speed matters. Uses a fast reader based on
 * PDF.js internals. Good default for most digital-native PDFs.
 */
async function extractPdfParseStrategy(
  buf: Buffer,
  verbose: boolean
): Promise<string> {
  log('PDF strategy: pdf-parse', verbose);
  const pdfParse = require('pdf-parse') as (
    buf: Buffer,
    opts?: object
  ) => Promise<{ text: string; numpages: number }>;

  const data = await pdfParse(buf, {
    // Preserve whitespace structure
    pagerender: (pageData: any) => {
      return pageData
        .getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
        .then((textContent: any) => {
          let text = '';
          let lastY: number | undefined;
          for (const item of textContent.items) {
            if (lastY !== undefined && item.transform[5] !== lastY) text += '\n';
            text += item.str;
            lastY = item.transform[5];
          }
          return text;
        });
    },
  });

  return data.text;
}

/**
 * Strategy 3 — pdf2json
 *
 * Best for: PDFs with form fields, tables, or structured layouts.
 * Extracts text with positional information and reconstructs layout.
 * Good for government documents, forms, structured reports.
 */
async function extractPdf2JsonStrategy(
  buf: Buffer,
  verbose: boolean
): Promise<string> {
  log('PDF strategy: pdf2json', verbose);
  const PDFParser = require('pdf2json') as any;

  return new Promise((resolve, reject) => {
    const pdfParser = new PDFParser(null, 1); // 1 = raw text mode

    pdfParser.on('pdfParser_dataError', (err: any) =>
      reject(new Error(err.parserError))
    );

    pdfParser.on('pdfParser_dataReady', (pdfData: any) => {
      const pages: string[] = [];

      for (const page of pdfData.Pages || []) {
        // Group text runs by their vertical position (T = top)
        const rows: Map<number, string[]> = new Map();

        for (const text of page.Texts || []) {
          const y = Math.round(text.y * 10); // normalise to integer bucket
          if (!rows.has(y)) rows.set(y, []);
          const decoded = decodeURIComponent(
            (text.R || []).map((r: any) => r.T).join('')
          );
          rows.get(y)!.push(decoded);
        }

        // Sort by vertical position and join rows
        const sortedRows = Array.from(rows.entries())
          .sort(([a], [b]) => a - b)
          .map(([, parts]) => parts.join(' '));

        pages.push(sortedRows.join('\n'));
      }

      resolve(pages.join('\n\n---\n\n'));
    });

    pdfParser.parseBuffer(buf);
  });
}

/**
 * Strategy 4 — raw byte stream
 *
 * Best for: damaged PDFs, encrypted PDFs without passwords, PDFs where other
 * strategies return empty or garbled text.
 *
 * Scans the raw PDF byte stream for BT (Begin Text) / ET (End Text) operators
 * and extracts all printable strings from parenthesised literals and
 * hex strings. Recovers text even from many encrypted files.
 */
async function extractRawStreamStrategy(
  buf: Buffer,
  verbose: boolean
): Promise<string> {
  log('PDF strategy: raw byte stream', verbose);

  const content = buf.toString('latin1');
  const chunks: string[] = [];

  // Match all BT...ET blocks
  const btEtRe = /BT\s*([\s\S]*?)\s*ET/g;
  let btMatch: RegExpExecArray | null;

  while ((btMatch = btEtRe.exec(content)) !== null) {
    const block = btMatch[1];

    // Extract parenthesised strings: (Hello World)
    const parenRe = /\(([^)\\]*(?:\\.[^)\\]*)*)\)/g;
    let pm: RegExpExecArray | null;
    const blockChunks: string[] = [];

    while ((pm = parenRe.exec(block)) !== null) {
      // Unescape common PDF escape sequences
      const str = pm[1]
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\\(/g, '(')
        .replace(/\\\)/g, ')')
        .replace(/\\\\/g, '\\')
        .replace(/\\([0-7]{1,3})/g, (_, oct) =>
          String.fromCharCode(parseInt(oct, 8))
        );
      blockChunks.push(str);
    }

    // Extract hex strings: <48656c6c6f>
    const hexRe = /<([0-9a-fA-F\s]+)>/g;
    let hm: RegExpExecArray | null;
    while ((hm = hexRe.exec(block)) !== null) {
      const hex = hm[1].replace(/\s/g, '');
      if (hex.length % 2 !== 0) continue;
      let decoded = '';
      for (let i = 0; i < hex.length; i += 2) {
        decoded += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      }
      // Only keep printable ASCII
      if (/^[\x20-\x7E\n\r\t]+$/.test(decoded)) blockChunks.push(decoded);
    }

    if (blockChunks.length) chunks.push(blockChunks.join(''));
  }

  if (chunks.length === 0) {
    // Last-resort: grab all printable ASCII runs ≥ 4 chars outside binary blobs
    const printRe = /[\x20-\x7E\n\r\t]{4,}/g;
    let pm: RegExpExecArray | null;
    while ((pm = printRe.exec(content)) !== null) {
      if (!/^[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(pm[0])) {
        chunks.push(pm[0]);
      }
    }
  }

  return chunks.join('\n');
}

/**
 * Auto-select the best PDF strategy.
 *
 * Heuristics:
 * - If the PDF has a cross-reference stream (PDF 1.5+), prefer pdfjs.
 * - If it contains AcroForm fields, use pdf2json.
 * - If text-layer is absent or all strategies return < 100 chars, use raw.
 * - Otherwise default to pdf-parse (fastest, most compatible).
 */
async function extractPdfAuto(
  buf: Buffer,
  verbose: boolean
): Promise<{ text: string; method: PdfMethod }> {
  const header = buf.slice(0, 1024).toString('latin1');

  // Detect AcroForm (PDF forms)
  if (buf.indexOf('/AcroForm') !== -1) {
    try {
      const text = await extractPdf2JsonStrategy(buf, verbose);
      if (text.trim().length > 100) return { text, method: 'pdf2json' };
    } catch { /* fall through */ }
  }

  // Try pdfjs-dist for modern PDFs (cross-reference streams, Type0 fonts)
  if (header.includes('xref') || buf.indexOf('/XObject') !== -1) {
    try {
      const text = await extractPdfJsDistStrategy(buf, verbose);
      if (text.trim().length > 100) return { text, method: 'pdfjs' };
    } catch { /* fall through */ }
  }

  // Fast default
  try {
    const text = await extractPdfParseStrategy(buf, verbose);
    if (text.trim().length > 100) return { text, method: 'pdf-parse' };
  } catch { /* fall through */ }

  // Fallback raw
  log('All primary strategies yielded little text — falling back to raw stream', verbose);
  const text = await extractRawStreamStrategy(buf, verbose);
  return { text, method: 'raw' };
}

/**
 * Convert raw extracted PDF text to structured Markdown.
 *
 * Heuristics applied:
 *  - Lines that are ALL CAPS and short → h2 heading
 *  - Lines that are Title Case, short, and followed by a blank line → h3
 *  - "Chapter N" / "Part N" → h1
 *  - Page-break markers removed
 *  - Running headers/footers (repeated short lines) removed
 *  - Hyphenated line-breaks re-joined
 *  - Smart quotes normalised
 */
function pdfTextToMarkdown(raw: string): string {
  const lines = raw.split('\n');
  const out: string[] = [];

  // Detect running headers/footers: lines that appear ≥ 5 times
  const freq: Map<string, number> = new Map();
  for (const l of lines) {
    const t = l.trim();
    if (t.length > 0 && t.length < 80) freq.set(t, (freq.get(t) ?? 0) + 1);
  }
  const boilerplate = new Set(
    Array.from(freq.entries())
      .filter(([, n]) => n >= 5)
      .map(([t]) => t)
  );

  let i = 0;
  while (i < lines.length) {
    const raw_line = lines[i];
    const line = raw_line.trimEnd();
    const trimmed = line.trim();
    i++;

    // Skip empty-ish boilerplate
    if (boilerplate.has(trimmed)) continue;

    // Page-break markers
    if (/^\f/.test(raw_line) || trimmed === '---') {
      out.push('\n---\n');
      continue;
    }

    if (trimmed === '') {
      out.push('');
      continue;
    }

    // Chapter / Part headings
    if (/^(chapter|part)\s+(\d+|[ivxlcdm]+)/i.test(trimmed)) {
      out.push(`\n# ${trimmed}\n`);
      continue;
    }

    // ALL-CAPS short line → h2
    if (
      trimmed === trimmed.toUpperCase() &&
      trimmed.length > 2 &&
      trimmed.length < 60 &&
      /[A-Z]/.test(trimmed)
    ) {
      out.push(`\n## ${trimmed}\n`);
      continue;
    }

    // Title Case short line followed by a blank → h3
    const nextTrimmed = (lines[i] || '').trim();
    const isTitleCase =
      trimmed.length < 60 &&
      trimmed.split(' ').every(w => !w || /^[A-Z\d"']/.test(w)) &&
      nextTrimmed === '';
    if (isTitleCase) {
      out.push(`\n### ${trimmed}\n`);
      continue;
    }

    // Soft hyphen at end of line: re-join with next
    if (line.endsWith('-') && i < lines.length) {
      const continuation = lines[i]?.trim();
      if (continuation && /^[a-z]/.test(continuation)) {
        out.push(trimmed.slice(0, -1) + continuation);
        i++; // consume next line
        continue;
      }
    }

    // Normalise smart quotes/dashes
    const normalised = trimmed
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/\u2014/g, '—')
      .replace(/\u2013/g, '–')
      .replace(/\u2026/g, '...');

    out.push(normalised);
  }

  return out.join('\n');
}

// ── EPUB parser ───────────────────────────────────────────────────────────────

async function parseEpub(buf: Buffer, verbose: boolean): Promise<string> {
  log('Parsing EPUB', verbose);
  const AdmZip = require('adm-zip') as any;
  const { JSDOM } = require('jsdom') as typeof import('jsdom');
  const TurndownService = require('turndown') as any;

  const zip   = new AdmZip(buf);
  const entries: any[] = zip.getEntries();

  // Locate container.xml → OPF file path
  const containerEntry = entries.find((e: any) =>
    e.entryName === 'META-INF/container.xml'
  );
  if (!containerEntry) throw new Error('No META-INF/container.xml found in EPUB');

  const containerXml = containerEntry.getData().toString('utf8');
  const opfMatch = containerXml.match(/full-path="([^"]+\.opf)"/i);
  if (!opfMatch) throw new Error('Could not locate OPF file in container.xml');

  const opfPath    = opfMatch[1];
  const opfBase    = opfPath.substring(0, opfPath.lastIndexOf('/') + 1);
  const opfEntry   = entries.find((e: any) => e.entryName === opfPath);
  if (!opfEntry) throw new Error(`OPF file not found: ${opfPath}`);

  const opfXml  = opfEntry.getData().toString('utf8');
  const opfDom  = new JSDOM(opfXml, { contentType: 'application/xml' });
  const opfDoc  = opfDom.window.document;

  // Build id → href map from manifest
  const manifestMap: Map<string, string> = new Map();
  opfDoc.querySelectorAll('manifest item').forEach((item) => {
    const id  = item.getAttribute('id')  ?? '';
    const href = item.getAttribute('href') ?? '';
    manifestMap.set(id, opfBase + href);
  });

  // Extract spine order
  const spineItems: string[] = [];
  opfDoc.querySelectorAll('spine itemref').forEach((ref) => {
    const idref = ref.getAttribute('idref') ?? '';
    const href  = manifestMap.get(idref);
    if (href) spineItems.push(href);
  });

  // Extract title, author for front matter
  const title  = opfDoc.querySelector('metadata title')?.textContent?.trim() ?? 'Untitled';
  const author = opfDoc.querySelector('metadata creator')?.textContent?.trim() ?? '';

  // Convert each HTML chapter
  const td = new TurndownService({
    headingStyle   : 'atx',
    bulletListMarker: '-',
    codeBlockStyle : 'fenced',
    hr             : '---',
  });

  // Preserve tables
  const tgp = require('turndown-plugin-gfm');
  td.use(tgp.tables);
  td.use(tgp.strikethrough);

  const sections: string[] = [
    `# ${title}`,
    author ? `\n*${author}*\n` : '',
    '\n---\n',
  ];

  for (const href of spineItems) {
    const chapterEntry = entries.find(
      (e: any) => e.entryName === href || e.entryName === href.replace(/^\//, '')
    );
    if (!chapterEntry) {
      log(`  Chapter not found in zip: ${href}`, verbose);
      continue;
    }

    const html = chapterEntry.getData().toString('utf8');
    const dom  = new JSDOM(html);
    const body = dom.window.document.body;

    // Remove nav/aside/header elements that are not content
    for (const sel of ['nav', 'aside', '.navigation', '#toc']) {
      body.querySelectorAll(sel).forEach((el: any) => el.remove());
    }

    const md = td.turndown(body.innerHTML);
    if (md.trim()) {
      sections.push(md.trim());
      sections.push('\n---\n');
    }

    log(`  Converted: ${href}`, verbose);
  }

  return sections.join('\n');
}

// ── DOCX parser ───────────────────────────────────────────────────────────────

async function parseDocx(buf: Buffer, verbose: boolean): Promise<string> {
  log('Parsing DOCX via mammoth → HTML → turndown', verbose);
  const mammoth = require('mammoth') as typeof import('mammoth');
  const TurndownService = require('turndown') as any;
  const tgp = require('turndown-plugin-gfm') as any;

  // mammoth.convertToMarkdown is available at runtime but absent from the
  // bundled .d.ts; cast through any to call it safely.
  const mammothAny = mammoth as any;
  let markdown: string;

  if (typeof mammothAny.convertToMarkdown === 'function') {
    const result = await mammothAny.convertToMarkdown({ buffer: buf });
    result.messages?.forEach((m: any) => log(`  mammoth: ${m.message}`, verbose));
    markdown = result.value as string;
  } else {
    // Fallback: convert to HTML first, then to markdown via turndown
    const result = await mammoth.convertToHtml({ buffer: buf });
    result.messages.forEach(m => log(`  mammoth: ${m.message}`, verbose));

    const td = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
    td.use(tgp.tables);
    markdown = td.turndown(result.value);
  }

  return markdown;
}

// ── HTML parser ───────────────────────────────────────────────────────────────

async function parseHtml(
  content: string,
  verbose: boolean
): Promise<string> {
  log('Parsing HTML via turndown', verbose);
  const TurndownService = require('turndown') as any;
  const tgp = require('turndown-plugin-gfm');
  const { JSDOM } = require('jsdom') as typeof import('jsdom');

  const dom  = new JSDOM(content);
  const body = dom.window.document.body;

  const td = new TurndownService({
    headingStyle   : 'atx',
    bulletListMarker: '-',
    codeBlockStyle : 'fenced',
  });
  td.use(tgp.tables);

  return td.turndown(body.innerHTML);
}

// ── RTF parser ────────────────────────────────────────────────────────────────

async function parseRtf(buf: Buffer, verbose: boolean): Promise<string> {
  log('Parsing RTF', verbose);

  const enc  = await detectEncoding(buf);
  const text = buf.toString(enc);

  // Strip RTF control words and groups
  let plain = text
    // Remove embedded objects/pictures
    .replace(/\{\\pict[\s\S]*?\}/g, '')
    // Remove info block
    .replace(/\{\\info[\s\S]*?\}/g, '')
    // Remove stylesheets
    .replace(/\{\\stylesheet[\s\S]*?\}/g, '')
    // Remove fonttbl
    .replace(/\{\\fonttbl[\s\S]*?\}/g, '')
    // Remove colortbl
    .replace(/\{\\colortbl[\s\S]*?\}/g, '')
    // Remove header/footer
    .replace(/\{\\(?:header|footer|headerl|headerr|footerl|footerr)[\s\S]*?\}/g, '')
    // Remove all other groups
    .replace(/\{[^{}]*\}/g, ' ')
    // Convert paragraph marks to newlines
    .replace(/\\par\b/g, '\n')
    .replace(/\\line\b/g, '\n')
    // Convert section breaks
    .replace(/\\sect\b/g, '\n---\n')
    // Convert tabs
    .replace(/\\tab\b/g, '\t')
    // Handle Unicode escapes: \uN?
    .replace(/\\u(-?\d+)\?/g, (_, n) =>
      String.fromCodePoint(((parseInt(n) % 65536) + 65536) % 65536)
    )
    // Remove remaining control words
    .replace(/\\[a-z*]+[-]?\d*\s?/gi, '')
    // Cleanup escaped chars
    .replace(/\\{/g, '{')
    .replace(/\\}/g, '}')
    .replace(/\\\\/g, '\\')
    // Remove binary data markers
    .replace(/\\bin\d+/g, '')
    // Collapse whitespace
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Heuristic heading detection
  const lines = plain.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) { out.push(''); continue; }
    if (t.length < 60 && t === t.toUpperCase() && /[A-Z]/.test(t)) {
      out.push(`## ${t}`);
    } else if (t.length < 60 && /^(Chapter|Part)\s+\d+/i.test(t)) {
      out.push(`# ${t}`);
    } else {
      out.push(t);
    }
  }
  return out.join('\n');
}

// ── ODT parser ────────────────────────────────────────────────────────────────

async function parseOdt(buf: Buffer, verbose: boolean): Promise<string> {
  log('Parsing ODT', verbose);
  const AdmZip  = require('adm-zip') as any;
  const { JSDOM } = require('jsdom') as typeof import('jsdom');
  const TurndownService = require('turndown') as any;

  const zip       = new AdmZip(buf);
  const contentXmlEntry = zip.getEntry('content.xml');
  if (!contentXmlEntry) throw new Error('content.xml not found in ODT file');

  const contentXml = contentXmlEntry.getData().toString('utf8');

  // Map ODT XML elements to HTML for turndown conversion
  let html = contentXml
    // Headings
    .replace(
      /<text:h[^>]*text:outline-level="(\d)"[^>]*>([\s\S]*?)<\/text:h>/g,
      (_match: string, level: string, content: string) => `<h${level}>${content}</h${level}>`
    )
    // Paragraphs
    .replace(/<text:p[^>]*>([\s\S]*?)<\/text:p>/g, '<p>$1</p>')
    // Spans
    .replace(/<text:span[^>]*>([\s\S]*?)<\/text:span>/g, '$1')
    // Line breaks
    .replace(/<text:line-break\/>/g, '<br>')
    // Bold
    .replace(/<text:s[^>]*?bold[^>]*>([\s\S]*?)<\/text:s>/g, '<strong>$1</strong>')
    // Tabs
    .replace(/<text:tab\/>/g, '&nbsp;&nbsp;')
    // Lists
    .replace(/<text:list[^>]*>([\s\S]*?)<\/text:list>/g, '<ul>$1</ul>')
    .replace(/<text:list-item[^>]*>([\s\S]*?)<\/text:list-item>/g, '<li>$1</li>')
    // Remove namespace prefixes for remaining tags
    .replace(/<\/?(?:office|draw|fo|style|dc|meta|number|svg|table|xlink|xml):[^>]*>/g, '');

  const dom  = new JSDOM(html);
  const body = dom.window.document.body;
  const td   = new TurndownService({ headingStyle: 'atx' });
  return td.turndown(body.innerHTML);
}

// ── Plain text / Markdown passthrough ─────────────────────────────────────────

async function parsePlainText(
  buf: Buffer,
  encoding: BufferEncoding | 'auto',
  verbose: boolean
): Promise<string> {
  log('Parsing plain text', verbose);
  const enc = encoding === 'auto' ? await detectEncoding(buf) : encoding;
  log(`  Encoding: ${enc}`, verbose);
  return buf.toString(enc);
}

// ── Main parse function ───────────────────────────────────────────────────────

export async function parseToMarkdown(
  input       : string | Buffer,
  ext?        : string,
  options     : ParseOptions = {}
): Promise<ParseResult> {
  const {
    pdfMethod = 'auto',
    encoding  = 'auto',
    verbose   = false,
  } = options;

  const warnings: string[] = [];
  let buf: Buffer;
  let extension: string;

  if (typeof input === 'string') {
    if (!fs.existsSync(input)) throw new Error(`File not found: ${input}`);
    buf       = fs.readFileSync(input);
    extension = (ext ?? path.extname(input)).toLowerCase().replace(/^\./, '');
    log(`Input: ${input} (${extension}, ${buf.length} bytes)`, verbose);
  } else {
    buf       = input;
    extension = (ext ?? '').toLowerCase().replace(/^\./, '');
  }

  let markdown   = '';
  let usedMethod : PdfMethod | undefined;

  switch (extension) {

    case 'pdf': {
      let text: string;

      if (pdfMethod === 'auto') {
        const result = await extractPdfAuto(buf, verbose);
        text       = result.text;
        usedMethod = result.method;
      } else {
        usedMethod = pdfMethod;
        switch (pdfMethod) {
          case 'pdfjs'     : text = await extractPdfJsDistStrategy(buf, verbose);  break;
          case 'pdf-parse' : text = await extractPdfParseStrategy(buf, verbose);   break;
          case 'pdf2json'  : text = await extractPdf2JsonStrategy(buf, verbose);   break;
          case 'raw'       : text = await extractRawStreamStrategy(buf, verbose);  break;
          default          : throw new Error(`Unknown PDF method: ${pdfMethod}`);
        }
      }

      if (text.trim().length < 50) {
        warnings.push(`PDF extraction yielded very little text (${text.trim().length} chars). ` +
          'The file may be image-only. Consider OCR (Tesseract) for scanned documents.');
      }

      markdown = pdfTextToMarkdown(text);
      break;
    }

    case 'epub':
      markdown = await parseEpub(buf, verbose);
      break;

    case 'docx':
    case 'doc':
      markdown = await parseDocx(buf, verbose);
      break;

    case 'html':
    case 'htm':
    case 'xhtml': {
      const enc2 = encoding === 'auto' ? await detectEncoding(buf) : encoding;
      markdown = await parseHtml(buf.toString(enc2), verbose);
      break;
    }

    case 'rtf':
      markdown = await parseRtf(buf, verbose);
      break;

    case 'odt':
      markdown = await parseOdt(buf, verbose);
      break;

    case 'md':
    case 'markdown':
    case 'txt':
    case 'text':
    default:
      if (!['md','markdown','txt','text'].includes(extension)) {
        warnings.push(`Unrecognised extension ".${extension}" — treating as plain text.`);
      }
      markdown = await parsePlainText(buf, encoding, verbose);
      break;
  }

  markdown = normalise(markdown);

  return {
    markdown,
    pdfMethod : usedMethod,
    charCount : markdown.length,
    warnings,
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args    = process.argv.slice(2);
  const verbose = args.includes('--verbose');

  const methodIdx = args.indexOf('--pdf-method');
  const pdfMethod = (
    methodIdx !== -1 ? args[methodIdx + 1] : 'auto'
  ) as PdfMethod;

  const encIdx  = args.indexOf('--encoding');
  const encoding = (
    encIdx !== -1 ? args[encIdx + 1] : 'auto'
  ) as BufferEncoding | 'auto';

  const positional = args.filter(a => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--pdf-method' && args[args.indexOf(a) - 1] !== '--encoding');

  if (positional.length === 0) {
    process.stderr.write(
      'Usage: parse-to-markdown <input-file> [output.md] [--pdf-method auto|pdfjs|pdf-parse|pdf2json|raw] [--encoding auto|utf8|latin1] [--verbose]\n'
    );
    process.exit(1);
  }

  const inputFile  = positional[0];
  const outputFile = positional[1] ?? inputFile.replace(/\.[^.]+$/, '') + '.md';

  try {
    const result = await parseToMarkdown(inputFile, undefined, {
      pdfMethod,
      encoding,
      verbose,
    });

    fs.writeFileSync(outputFile, result.markdown, 'utf8');

    process.stderr.write(`✓ Written: ${outputFile} (${result.charCount.toLocaleString()} chars)\n`);
    if (result.pdfMethod)  process.stderr.write(`  PDF method: ${result.pdfMethod}\n`);
    if (result.warnings.length) {
      result.warnings.forEach(w => process.stderr.write(`  ⚠ ${w}\n`));
    }
  } catch (err: any) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}

// Run CLI only when executed directly
if (require.main === module) main();
