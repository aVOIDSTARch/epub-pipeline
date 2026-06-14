/**
 * enrich-epub-metadata.ts
 *
 * Looks up book metadata from multiple online APIs and updates an EPUB
 * file's OPF package document with the retrieved information.
 *
 * API sources (tried in priority order, results merged):
 *
 *   1. Google Books API
 *      https://developers.google.com/books/docs/v1/using
 *      Free, no key required for basic search (up to 1000 req/day unauthenticated)
 *      Provides: title, authors, publisher, date, description, ISBN, subjects,
 *                page count, language, categories, thumbnail cover
 *
 *   2. Open Library API
 *      https://openlibrary.org/developers/api
 *      Completely free, no key required
 *      Provides: title, authors, publish date, subjects, ISBN, cover URL,
 *                description, edition count, works
 *
 *   3. WorldCat / OCLC SRU
 *      Free read-only access
 *      Provides: title, author, publisher, date, subjects, OCLC number
 *
 * Search strategies:
 *   - By ISBN (most accurate) if present in current EPUB metadata
 *   - By "title + author" string search across all APIs
 *   - Results are scored and the best match selected
 *
 * What gets updated in the EPUB:
 *   - All dc:* elements (title, creator, publisher, date, description,
 *     subject, language, rights)
 *   - series / series-index meta elements
 *   - cover image (if --update-cover is passed and a cover URL is found)
 *   - dcterms:modified timestamp
 *
 * CLI:
 *   npx ts-node src/enrich-epub-metadata.ts <input.epub> [output.epub] [options]
 *
 *   --isbn          ISBN-10 or ISBN-13 (skips title search)
 *   --title         Override title used for search
 *   --author        Override author used for search
 *   --api-key       Google Books API key (optional, raises rate limits)
 *   --update-cover  Download and replace cover image if found
 *   --dry-run       Print what would be changed, don't write file
 *   --prefer        google | openlibrary | worldcat  (force a source)
 *   --merge         Merge metadata from all sources (default: highest confidence)
 *   --verbose
 */

import fs    from 'fs';
import path  from 'path';
import https from 'https';
import http  from 'http';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface BookMetadata {
  title?       : string;
  authors?     : string[];
  publisher?   : string;
  publishDate? : string;        // YYYY or YYYY-MM-DD
  description? : string;
  subjects?    : string[];
  language?    : string;
  isbn10?      : string;
  isbn13?      : string;
  oclc?        : string;
  pageCount?   : number;
  series?      : string;
  seriesIndex? : number;
  coverUrl?    : string;
  rights?      : string;
  /** 0–1 confidence score from the matching algorithm */
  confidence?  : number;
  source?      : string;
}

export type ApiPreference = 'auto' | 'google' | 'openlibrary' | 'worldcat';

export interface EnrichOptions {
  isbn?         : string;
  titleOverride?: string;
  authorOverride?: string;
  apiKey?       : string;       // Google Books API key
  updateCover?  : boolean;
  dryRun?       : boolean;
  prefer?       : ApiPreference;
  merge?        : boolean;
  verbose?      : boolean;
}

export interface EnrichResult {
  found          : boolean;
  source?        : string;
  metadata?      : BookMetadata;
  fieldsUpdated  : string[];
  warnings       : string[];
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function log(msg: string, verbose: boolean): void {
  if (verbose) process.stderr.write(`[enrich] ${msg}\n`);
}

function warn(msg: string, warnings: string[]): void {
  warnings.push(msg);
  process.stderr.write(`  ⚠ ${msg}\n`);
}

/** Simple HTTPS GET returning a string */
async function httpGet(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, {
      headers: {
        'User-Agent': 'BookMetadataEnricher/1.0 (epub-tools; contact@example.com)',
        'Accept'    : 'application/json, text/xml, */*',
      },
    }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        // Follow one redirect
        return httpGet(res.headers.location!).then(resolve).catch(reject);
      }
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

async function httpGetBinary(url: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    client.get(url, { headers: { 'User-Agent': 'BookMetadataEnricher/1.0' } }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return httpGetBinary(res.headers.location!).then(resolve).catch(reject);
      }
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function cleanText(s: string): string {
  return s
    .replace(/<[^>]+>/g, ' ')      // strip HTML tags
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function normaliseIsbn(isbn: string): { isbn10?: string; isbn13?: string } {
  const clean = isbn.replace(/[^0-9X]/gi, '');
  if (clean.length === 10) return { isbn10: clean };
  if (clean.length === 13) return { isbn13: clean };
  return {};
}

/**
 * Levenshtein distance for fuzzy title matching.
 */
function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

/**
 * Score a candidate result against what we're looking for.
 * Returns a value 0–1.
 */
function scoreResult(
  candidate : BookMetadata,
  wantTitle : string,
  wantAuthor: string
): number {
  let score = 0;

  if (candidate.title) {
    const dist = levenshtein(
      candidate.title.toLowerCase(),
      wantTitle.toLowerCase()
    );
    const maxLen = Math.max(candidate.title.length, wantTitle.length);
    score += 0.6 * (1 - dist / maxLen);
  }

  if (candidate.authors?.length && wantAuthor) {
    const bestAuthorScore = Math.max(
      ...candidate.authors.map(a => {
        const dist = levenshtein(a.toLowerCase(), wantAuthor.toLowerCase());
        return 1 - dist / Math.max(a.length, wantAuthor.length);
      })
    );
    score += 0.4 * bestAuthorScore;
  }

  return Math.min(1, score);
}

// ── Google Books API ──────────────────────────────────────────────────────────

async function fetchGoogleBooks(
  query  : string,
  apiKey : string,
  verbose: boolean
): Promise<BookMetadata[]> {
  const keyParam = apiKey ? `&key=${encodeURIComponent(apiKey)}` : '';
  const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}&maxResults=5&langRestrict=en${keyParam}`;

  log(`  Google Books: ${url.replace(apiKey, '[key]')}`, verbose);

  let body: string;
  try {
    body = await httpGet(url);
  } catch (e: any) {
    log(`  Google Books request failed: ${e.message}`, verbose);
    return [];
  }

  let data: any;
  try { data = JSON.parse(body); } catch { return []; }

  if (!data.items?.length) return [];

  return data.items.map((item: any): BookMetadata => {
    const vi = item.volumeInfo ?? {};
    const isbns = (vi.industryIdentifiers ?? []) as Array<{ type: string; identifier: string }>;
    const isbn13 = isbns.find(i => i.type === 'ISBN_13')?.identifier;
    const isbn10 = isbns.find(i => i.type === 'ISBN_10')?.identifier;

    let coverUrl = vi.imageLinks?.extraLarge
      ?? vi.imageLinks?.large
      ?? vi.imageLinks?.medium
      ?? vi.imageLinks?.smallThumbnail;

    // Upgrade to HTTPS
    if (coverUrl) coverUrl = coverUrl.replace(/^http:/, 'https:');
    // Remove zoom restriction to get higher-res
    if (coverUrl) coverUrl = coverUrl.replace(/&zoom=\d+/, '&zoom=0');

    return {
      title      : vi.title          ? cleanText(vi.title)                           : undefined,
      authors    : vi.authors         ? vi.authors.map(cleanText)                     : undefined,
      publisher  : vi.publisher       ? cleanText(vi.publisher)                       : undefined,
      publishDate: vi.publishedDate,
      description: vi.description     ? cleanText(vi.description).slice(0, 2000)      : undefined,
      subjects   : vi.categories      ? vi.categories.map(cleanText)                  : undefined,
      language   : vi.language,
      pageCount  : vi.pageCount,
      isbn10,
      isbn13,
      coverUrl,
      source     : 'google',
    };
  });
}

// ── Open Library API ──────────────────────────────────────────────────────────

async function fetchOpenLibrary(
  query  : string,
  isbn   : string | undefined,
  verbose: boolean
): Promise<BookMetadata[]> {
  let url: string;

  if (isbn) {
    // ISBN lookup is most precise
    const clean = isbn.replace(/[^0-9X]/gi, '');
    url = `https://openlibrary.org/api/books?bibkeys=ISBN:${clean}&format=json&jscmd=details`;
  } else {
    url = `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=5&fields=title,author_name,publisher,first_publish_year,subject,isbn,cover_i,language,ia,key`;
  }

  log(`  Open Library: ${url}`, verbose);

  let body: string;
  try {
    body = await httpGet(url);
  } catch (e: any) {
    log(`  Open Library request failed: ${e.message}`, verbose);
    return [];
  }

  let data: any;
  try { data = JSON.parse(body); } catch { return []; }

  if (isbn) {
    // ISBN lookup returns a keyed object
    const key = Object.keys(data)[0];
    if (!key) return [];
    const details = data[key]?.details ?? {};
    const covers  = data[key]?.details?.covers ?? [];

    const coverUrl = covers.length
      ? `https://covers.openlibrary.org/b/id/${covers[0]}-L.jpg`
      : undefined;

    const isbns = details.isbn_13 ?? details.isbn_10 ?? [];
    return [{
      title      : details.title         ? cleanText(details.title)                  : undefined,
      authors    : details.authors       ? details.authors.map((a: any) => cleanText(a.name ?? '')) : undefined,
      publisher  : details.publishers    ? details.publishers.map((p: any) => cleanText(p.name ?? '')).join(', ') : undefined,
      publishDate: details.publish_date,
      description: details.description?.value ? cleanText(details.description.value).slice(0, 2000) : undefined,
      subjects   : details.subjects      ? details.subjects.map((s: any) => cleanText(typeof s === 'string' ? s : s.name ?? '')) : undefined,
      isbn13     : isbns.find((i: string) => i.replace(/[^0-9]/g,'').length === 13),
      isbn10     : isbns.find((i: string) => i.replace(/[^0-9]/g,'').length === 10),
      coverUrl,
      source     : 'openlibrary',
    }];
  }

  // Search results
  if (!data.docs?.length) return [];

  return (data.docs as any[]).map((doc): BookMetadata => {
    const coverId  = doc.cover_i;
    const coverUrl = coverId
      ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg`
      : undefined;

    const isbns: string[] = doc.isbn ?? [];

    return {
      title      : doc.title           ? cleanText(doc.title)                        : undefined,
      authors    : doc.author_name     ? doc.author_name.map(cleanText)              : undefined,
      publisher  : doc.publisher       ? doc.publisher[0]                            : undefined,
      publishDate: doc.first_publish_year ? String(doc.first_publish_year)           : undefined,
      subjects   : doc.subject         ? doc.subject.slice(0, 10).map(cleanText)     : undefined,
      isbn13     : isbns.find(i => i.replace(/[^0-9]/g,'').length === 13),
      isbn10     : isbns.find(i => i.replace(/[^0-9]/g,'').length === 10),
      coverUrl,
      source     : 'openlibrary',
    };
  });
}

// ── WorldCat SRU ──────────────────────────────────────────────────────────────

async function fetchWorldCat(
  query  : string,
  verbose: boolean
): Promise<BookMetadata[]> {
  // WorldCat SRU endpoint — free read-only access
  const sruUrl = 'https://www.worldcat.org/webservices/catalog/search/sru';
  const url = `${sruUrl}?wskey=0&query=${encodeURIComponent(`srw.ti="${query}"`)}&maximumRecords=5&recordSchema=info%3Asrw%2Fschema%2F1%2Fdc`;

  log(`  WorldCat SRU: ${url.slice(0, 80)}…`, verbose);

  let body: string;
  try {
    body = await httpGet(url);
  } catch (e: any) {
    log(`  WorldCat request failed: ${e.message}`, verbose);
    return [];
  }

  const results: BookMetadata[] = [];

  // Parse Dublin Core records from SRU XML response
  const recordRe = /<srw:record>([\s\S]*?)<\/srw:record>/g;
  let rMatch: RegExpExecArray | null;

  while ((rMatch = recordRe.exec(body)) !== null) {
    const rec = rMatch[1];

    const extract = (tag: string): string[] => {
      const re  = new RegExp(`<(?:dc|dcterms):${tag}[^>]*>([^<]*)<\/(?:dc|dcterms):${tag}>`, 'g');
      const out : string[] = [];
      let   m   : RegExpExecArray | null;
      while ((m = re.exec(rec)) !== null) out.push(cleanText(m[1]));
      return out;
    };

    const titles     = extract('title');
    const creators   = extract('creator');
    const publishers = extract('publisher');
    const dates      = extract('date');
    const subjects   = extract('subject');
    const identifiers= extract('identifier');

    const isbn13 = identifiers.find(i => /^97[89]/.test(i.replace(/[^0-9]/g,'')));
    const oclc   = identifiers.find(i => /^ocolc/i.test(i))?.replace(/[^0-9]/g,'');

    if (titles.length) {
      results.push({
        title      : titles[0],
        authors    : creators,
        publisher  : publishers[0],
        publishDate: dates[0],
        subjects   : subjects.slice(0, 10),
        isbn13,
        oclc,
        source     : 'worldcat',
      });
    }
  }

  return results;
}

// ── EPUB OPF reading ──────────────────────────────────────────────────────────

interface OpfData {
  opfPath    : string;
  opfContent : string;
  existingMeta: BookMetadata;
}

function readEpubOpf(epubBuf: Buffer): OpfData {
  const AdmZip = require('adm-zip') as any;
  const zip    = new AdmZip(epubBuf);

  // Find OPF via container.xml
  const containerEntry = zip.getEntry('META-INF/container.xml');
  if (!containerEntry) throw new Error('Not a valid EPUB: missing META-INF/container.xml');

  const containerXml = containerEntry.getData().toString('utf8');
  const opfMatch = containerXml.match(/full-path="([^"]+\.opf)"/i);
  if (!opfMatch) throw new Error('Could not find OPF path in container.xml');

  const opfPath = opfMatch[1];
  const opfEntry = zip.getEntry(opfPath);
  if (!opfEntry) throw new Error(`OPF file not found in EPUB: ${opfPath}`);

  const opfContent = opfEntry.getData().toString('utf8');

  // Extract current metadata
  const extractDc = (tag: string): string[] => {
    const re  = new RegExp(`<dc:${tag}[^>]*>([^<]*)<\/dc:${tag}>`, 'gi');
    const out : string[] = [];
    let   m   : RegExpExecArray | null;
    while ((m = re.exec(opfContent)) !== null) {
      const v = cleanText(m[1]);
      if (v) out.push(v);
    }
    return out;
  };

  const extractMeta = (prop: string): string | undefined => {
    const re = new RegExp(`<meta[^>]+property="${prop}"[^>]*>([^<]*)<\/meta>`, 'i');
    const m  = re.exec(opfContent);
    return m ? cleanText(m[1]) : undefined;
  };

  // Find ISBNs in existing identifiers
  const identifiers = extractDc('identifier');
  const isbn13 = identifiers.find(i => /^97[89]/.test(i.replace(/[^0-9]/g,'')));
  const isbn10 = identifiers.find(i =>
    /^[0-9]{9}[0-9X]$/i.test(i.replace(/[-\s]/g,'')) && !isbn13?.includes(i)
  );

  const existingMeta: BookMetadata = {
    title  : extractDc('title')[0],
    authors: extractDc('creator'),
    isbn13,
    isbn10,
  };

  return { opfPath, opfContent, existingMeta };
}

// ── OPF updating ──────────────────────────────────────────────────────────────

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
}

/**
 * Update OPF XML content with new metadata.
 * Uses string replacement to preserve unknown elements and structure.
 */
function updateOpfContent(
  opf      : string,
  meta     : BookMetadata,
  updated  : string[]
): string {
  let out = opf;

  const replaceDc = (tag: string, value: string) => {
    const existingRe = new RegExp(`<dc:${tag}[^>]*>[^<]*<\/dc:${tag}>`, 'i');
    const newTag = `<dc:${tag}>${escapeXml(value)}</dc:${tag}>`;
    if (existingRe.test(out)) {
      out = out.replace(existingRe, newTag);
    } else {
      // Insert before </metadata>
      out = out.replace('</metadata>', `  ${newTag}\n  </metadata>`);
    }
    updated.push(`dc:${tag}`);
  };

  const replaceMultiDc = (tag: string, values: string[]) => {
    // Remove all existing
    out = out.replace(new RegExp(`\\s*<dc:${tag}[^>]*>[^<]*<\/dc:${tag}>`, 'gi'), '');
    // Insert all before </metadata>
    const tags = values.map((v, i) =>
      `  <dc:${tag} id="${tag}${i}">${escapeXml(v)}</dc:${tag}>`
    ).join('\n');
    out = out.replace('</metadata>', `${tags}\n  </metadata>`);
    updated.push(`dc:${tag}`);
  };

  const replaceMeta = (property: string, value: string) => {
    const existingRe = new RegExp(`<meta[^>]+property="${property}"[^>]*>[^<]*<\/meta>`, 'i');
    const newTag = `<meta property="${property}">${escapeXml(value)}</meta>`;
    if (existingRe.test(out)) {
      out = out.replace(existingRe, newTag);
    } else {
      out = out.replace('</metadata>', `  ${newTag}\n  </metadata>`);
    }
    updated.push(property);
  };

  if (meta.title)         replaceDc('title', meta.title);
  if (meta.authors?.length) replaceMultiDc('creator', meta.authors);
  if (meta.publisher)     replaceDc('publisher', meta.publisher);
  if (meta.publishDate)   replaceDc('date', meta.publishDate);
  if (meta.description)   replaceDc('description', meta.description);
  if (meta.language)      replaceDc('language', meta.language);
  if (meta.rights)        replaceDc('rights', meta.rights);
  if (meta.subjects?.length) replaceMultiDc('subject', meta.subjects);

  if (meta.isbn13) {
    // Update or add ISBN-13 identifier
    const isbnRe = /<dc:identifier[^>]*>[^<]*97[89][^<]*<\/dc:identifier>/i;
    const isbnTag = `<dc:identifier id="isbn13">${meta.isbn13}</dc:identifier>`;
    if (isbnRe.test(out)) {
      out = out.replace(isbnRe, isbnTag);
    } else {
      out = out.replace('</metadata>', `  ${isbnTag}\n  </metadata>`);
    }
    updated.push('isbn13');
  }

  if (meta.series) {
    replaceMeta('belongs-to-collection', meta.series);
    if (meta.seriesIndex != null) {
      replaceMeta('group-position', String(meta.seriesIndex));
    }
  }

  // Always update the modified timestamp
  replaceMeta('dcterms:modified', nowIso());

  return out;
}

// ── Merge metadata ────────────────────────────────────────────────────────────

/**
 * Merge multiple BookMetadata objects. Later entries win for scalar fields;
 * arrays are unioned (deduplicated).
 */
function mergeMetadata(items: BookMetadata[]): BookMetadata {
  const merged: BookMetadata = {};

  const fields: (keyof BookMetadata)[] = [
    'title','publisher','publishDate','description','language',
    'isbn10','isbn13','oclc','pageCount','series','seriesIndex',
    'coverUrl','rights','source','confidence',
  ];

  for (const meta of items) {
    for (const f of fields) {
      if (meta[f] != null && !merged[f]) (merged as any)[f] = meta[f];
    }
    // Merge author arrays
    if (meta.authors?.length) {
      if (!merged.authors) merged.authors = [];
      for (const a of meta.authors) {
        if (!merged.authors.includes(a)) merged.authors.push(a);
      }
    }
    // Merge subjects
    if (meta.subjects?.length) {
      if (!merged.subjects) merged.subjects = [];
      for (const s of meta.subjects) {
        if (!merged.subjects.includes(s)) merged.subjects.push(s);
      }
    }
  }

  return merged;
}

// ── Main enrich function ──────────────────────────────────────────────────────

export async function enrichEpubMetadata(
  epubBuf  : Buffer,
  options  : EnrichOptions = {}
): Promise<{ epub: Buffer; result: EnrichResult }> {
  const {
    isbn, titleOverride, authorOverride,
    apiKey = '', updateCover = false,
    dryRun = false, prefer = 'auto', merge = false,
    verbose = false,
  } = options;

  const warnings: string[]     = [];
  const fieldsUpdated: string[] = [];

  // ── Read existing EPUB metadata ───────────────────────────────────────────

  let opfData: OpfData;
  try {
    opfData = readEpubOpf(epubBuf);
  } catch (e: any) {
    return {
      epub: epubBuf,
      result: { found: false, fieldsUpdated: [], warnings: [`Could not read EPUB: ${e.message}`] },
    };
  }

  const { opfPath, opfContent, existingMeta } = opfData;
  const searchTitle  = titleOverride  ?? existingMeta.title  ?? '';
  const searchAuthor = authorOverride ?? existingMeta.authors?.[0] ?? '';
  const searchIsbn   = isbn ?? existingMeta.isbn13 ?? existingMeta.isbn10;

  log(`Search: "${searchTitle}" by "${searchAuthor}"${searchIsbn ? ` ISBN:${searchIsbn}` : ''}`, verbose);

  const query = isbn
    ? `isbn:${isbn}`
    : `${searchTitle}${searchAuthor ? ` ${searchAuthor}` : ''}`.trim();

  // ── Fetch from APIs ───────────────────────────────────────────────────────

  const allResults: BookMetadata[] = [];

  const fetchGoogle = async () => {
    const r = await fetchGoogleBooks(query, apiKey, verbose);
    allResults.push(...r);
  };
  const fetchOL = async () => {
    const r = await fetchOpenLibrary(query, searchIsbn, verbose);
    allResults.push(...r);
  };
  const fetchWC = async () => {
    const r = await fetchWorldCat(searchTitle, verbose);
    allResults.push(...r);
  };

  if (prefer === 'google') {
    await fetchGoogle();
    if (!allResults.length) { await fetchOL(); await fetchWC(); }
  } else if (prefer === 'openlibrary') {
    await fetchOL();
    if (!allResults.length) { await fetchGoogle(); await fetchWC(); }
  } else if (prefer === 'worldcat') {
    await fetchWC();
    if (!allResults.length) { await fetchGoogle(); await fetchOL(); }
  } else {
    // Auto: try all in parallel
    await Promise.allSettled([fetchGoogle(), fetchOL(), fetchWC()]);
  }

  log(`Total candidates: ${allResults.length}`, verbose);

  if (!allResults.length) {
    warn('No metadata found from any API source.', warnings);
    return {
      epub  : epubBuf,
      result: { found: false, fieldsUpdated: [], warnings },
    };
  }

  // ── Score and select best match ───────────────────────────────────────────

  const scored = allResults.map(r => ({
    meta : r,
    score: scoreResult(r, searchTitle, searchAuthor),
  }));
  scored.sort((a, b) => b.score - a.score);

  scored.forEach(s => log(`  Score ${s.score.toFixed(3)}: "${s.meta.title}" (${s.meta.source})`, verbose));

  let finalMeta: BookMetadata;

  if (merge) {
    // Take top-3 and merge
    finalMeta = mergeMetadata(scored.slice(0, 3).map(s => s.meta));
    finalMeta.source = 'merged';
    log(`Merging top ${Math.min(3, scored.length)} results`, verbose);
  } else {
    const best = scored[0];
    finalMeta  = best.meta;
    finalMeta.confidence = best.score;
    log(`Best match (score=${best.score.toFixed(3)}): "${finalMeta.title}" from ${finalMeta.source}`, verbose);
  }

  // ── Print diff ────────────────────────────────────────────────────────────

  if (dryRun || verbose) {
    console.log('\n── Metadata diff ──────────────────────────────────────────');
    const fields: [string, any, any][] = [
      ['Title'      , existingMeta.title,               finalMeta.title],
      ['Author(s)'  , existingMeta.authors?.join('; '), finalMeta.authors?.join('; ')],
      ['Publisher'  , undefined,                         finalMeta.publisher],
      ['Date'       , undefined,                         finalMeta.publishDate],
      ['Language'   , undefined,                         finalMeta.language],
      ['ISBN-13'    , existingMeta.isbn13,               finalMeta.isbn13],
      ['Subjects'   , undefined,                         finalMeta.subjects?.slice(0,5).join(', ')],
      ['Description', undefined,                         finalMeta.description?.slice(0,120)],
      ['Cover URL'  , undefined,                         finalMeta.coverUrl],
    ];
    for (const [label, old, newv] of fields) {
      if (!newv) continue;
      const oldStr = old ? `"${old}"` : '(none)';
      const newStr = `"${newv}"`;
      console.log(`  ${label.padEnd(12)}: ${oldStr} → ${newStr}`);
    }
    console.log('───────────────────────────────────────────────────────────\n');
  }

  if (dryRun) {
    return {
      epub  : epubBuf,
      result: { found: true, source: finalMeta.source, metadata: finalMeta, fieldsUpdated: [], warnings },
    };
  }

  // ── Apply updates ─────────────────────────────────────────────────────────

  const newOpfContent = updateOpfContent(opfContent, finalMeta, fieldsUpdated);

  // Re-open ZIP and update
  const AdmZip    = require('adm-zip') as any;
  const zip       = new AdmZip(epubBuf);

  zip.updateFile(opfPath, Buffer.from(newOpfContent, 'utf8'));

  // ── Cover image update ────────────────────────────────────────────────────

  if (updateCover && finalMeta.coverUrl) {
    log(`Downloading cover: ${finalMeta.coverUrl}`, verbose);
    try {
      const coverBuf = await httpGetBinary(finalMeta.coverUrl);
      const ext      = finalMeta.coverUrl.split('.').pop()?.split('?')[0] ?? 'jpg';

      // Find existing cover-image entry in manifest
      const coverItemRe = /properties="cover-image"[^/]*href="([^"]+)"/i;
      const coverMatch  = coverItemRe.exec(newOpfContent);

      if (coverMatch) {
        const coverPath = opfPath.substring(0, opfPath.lastIndexOf('/') + 1) + coverMatch[1];
        zip.updateFile(coverPath, coverBuf);
        log(`  Cover updated: ${coverPath}`, verbose);
      } else {
        // Add a new cover image
        const opfBase   = opfPath.substring(0, opfPath.lastIndexOf('/') + 1);
        const coverPath = `${opfBase}images/cover.${ext}`;
        zip.addFile(coverPath, coverBuf);
        log(`  Cover added: ${coverPath}`, verbose);
      }

      fieldsUpdated.push('cover-image');
    } catch (e: any) {
      warn(`Could not download cover image: ${e.message}`, warnings);
    }
  }

  return {
    epub  : zip.toBuffer(),
    result: {
      found : true,
      source: finalMeta.source,
      metadata: finalMeta,
      fieldsUpdated,
      warnings,
    },
  };
}

/**
 * Enrich an EPUB file on disk and write the result.
 */
export async function enrichEpubFile(
  inputEpub  : string,
  outputEpub : string,
  options    : EnrichOptions = {}
): Promise<EnrichResult> {
  if (!fs.existsSync(inputEpub)) throw new Error(`File not found: ${inputEpub}`);
  const buf = fs.readFileSync(inputEpub);
  const { epub: newBuf, result } = await enrichEpubMetadata(buf, options);
  if (!options.dryRun) fs.writeFileSync(outputEpub, newBuf);
  return result;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const args    = process.argv.slice(2);
  const verbose = args.includes('--verbose');
  const dryRun  = args.includes('--dry-run');

  const positional = args.filter((a, i) => {
    if (a.startsWith('--')) return false;
    const prev = args[i - 1];
    if (prev?.startsWith('--')) return false;
    return true;
  });

  if (positional.length === 0) {
    process.stderr.write(
      'Usage: enrich-epub-metadata <input.epub> [output.epub] [options]\n' +
      '\nOptions:\n' +
      '  --isbn ISBN          Search by ISBN (most accurate)\n' +
      '  --title TEXT         Override title used for search\n' +
      '  --author TEXT        Override author used for search\n' +
      '  --api-key KEY        Google Books API key\n' +
      '  --update-cover       Download and replace cover image\n' +
      '  --dry-run            Show what would change, do not write\n' +
      '  --prefer SOURCE      google | openlibrary | worldcat\n' +
      '  --merge              Merge metadata from all sources\n' +
      '  --verbose\n'
    );
    process.exit(1);
  }

  const inputFile  = positional[0];
  const outputFile = positional[1]
    ?? inputFile.replace(/\.epub$/, '.enriched.epub');

  const options: EnrichOptions = {
    isbn          : getArg(args, '--isbn'),
    titleOverride : getArg(args, '--title'),
    authorOverride: getArg(args, '--author'),
    apiKey        : getArg(args, '--api-key'),
    updateCover   : args.includes('--update-cover'),
    dryRun,
    prefer        : (getArg(args, '--prefer') as ApiPreference) ?? 'auto',
    merge         : args.includes('--merge'),
    verbose,
  };

  try {
    const result = await enrichEpubFile(inputFile, outputFile, options);

    if (result.found) {
      process.stderr.write(`✓ Metadata found (source: ${result.source})\n`);
      if (result.fieldsUpdated.length) {
        process.stderr.write(`  Fields updated: ${result.fieldsUpdated.join(', ')}\n`);
      }
      if (!dryRun) {
        process.stderr.write(`  Written: ${outputFile}\n`);
      }
    } else {
      process.stderr.write('✗ No metadata found\n');
    }

    if (result.warnings.length) {
      result.warnings.forEach(w => process.stderr.write(`  ⚠ ${w}\n`));
    }
  } catch (err: any) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();
