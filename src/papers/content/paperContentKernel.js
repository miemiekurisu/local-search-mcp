import { DocumentFetcher } from './documentFetcher.js';
import { PaperContentLocator } from './paperContentLocator.js';
import { sectionChunker, splitTextIntoSections } from './sectionChunker.js';
import { canExtract as canExtractPdf, extractPdfText } from './extractors/pdfTextExtractor.js';
import { canExtract as canExtractHtml, extractHtmlPaper } from './extractors/htmlPaperExtractor.js';
import { canExtract as canExtractXml, extractXmlPaper } from './extractors/xmlPaperExtractor.js';
import { canExtract as canExtractTei, extractTei } from './extractors/teiExtractor.js';
import { abortError } from '../../utils/abort.js';

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal, 'paper content request aborted by caller');
}

export class PaperContentKernel {
  constructor({ paperKernel, paperCacheStore, fetchSemaphore = null, assertHeavyAllowed = null } = {}) {
    this.paperKernel = paperKernel;
    this.cache = paperCacheStore || null;
    this.fetchSemaphore = fetchSemaphore;
    this.assertHeavyAllowed = typeof assertHeavyAllowed === 'function' ? assertHeavyAllowed : null;
    this.fetcher = new DocumentFetcher(undefined, { fetchSemaphore, assertHeavyAllowed: this.assertHeavyAllowed });
    this.locator = new PaperContentLocator(paperKernel);
  }

  async _withFetchSlot(fn, signal) {
    throwIfAborted(signal);
    this.assertHeavyAllowed?.();
    if (!this.fetchSemaphore) return await fn();

    let release = null;
    try {
      release = await this.fetchSemaphore.acquire(signal);
      throwIfAborted(signal);
      this.assertHeavyAllowed?.();
      return await fn();
    } finally {
      release?.();
    }
  }

  async locateContent(args = {}) {
    const identifier = String(args.identifier || '').trim();
    if (!identifier) throw new Error('identifier is required');
    const signal = args.signal || null;
    throwIfAborted(signal);
    this.assertHeavyAllowed?.();

    const identifierType = args.identifier_type || this._detectType(identifier);
    const candidates = await this.locator.locate(identifier, identifierType, { signal });

    return { identifier, identifier_type: identifierType, candidates };
  }

  async fetchContent(args = {}) {
    const identifier = String(args.identifier || '').trim();
    if (!identifier) throw new Error('identifier is required');
    const signal = args.signal || null;
    throwIfAborted(signal);
    this.assertHeavyAllowed?.();

    const identifierType = args.identifier_type || this._detectType(identifier);
    const paperKey = args.paper_key || this._deriveKey(identifier, identifierType);

    if (this.cache && this.cache.enabled) {
      const cached = this.cache.findPaper(paperKey);
      if (cached.sections && cached.sections.length > 0) {
        throwIfAborted(signal);
        const entry = cached.sections[0];
        const data = await this.cache.readJson(entry.id);
        if (data) {
          return {
            paper_key: paperKey,
            identifier,
            identifier_type: identifierType,
            cached: true,
            sections: data.data
          };
        }
      }
    }

    const candidates = await this.locator.locate(identifier, identifierType, { signal });
    if (candidates.length === 0) {
      return {
        paper_key: paperKey,
        identifier,
        identifier_type: identifierType,
        error: 'No open access locations found',
        candidates: []
      };
    }

    let lastError = null;
    for (const candidate of candidates) {
      throwIfAborted(signal);
      try {
        const { result, extracted, chunked } = await this._withFetchSlot(async () => {
          const fetched = await this.fetcher.fetch(candidate.url, {
            expectedType: candidate.format,
            signal,
            skipSemaphore: true
          });
          throwIfAborted(signal);
          this.assertHeavyAllowed?.();
          const parsed = await this._extract(fetched.buffer, fetched.variant, candidate.url);
          throwIfAborted(signal);
          return {
            result: fetched,
            extracted: parsed,
            chunked: sectionChunker(parsed)
          };
        }, signal);

        if (this.cache && this.cache.enabled) {
          try {
            await this.cache.storeRaw(candidate.format, candidate.url, result.buffer, {
              paper_key: paperKey,
              identifier_type: identifierType,
              identifier_value: identifier,
              source: candidate.source,
              mime_type: result.mimeType,
              open_access_status: candidate.isOpenAccess ? 'gold' : 'unknown',
              license: candidate.license || null,
              pinned: false
            });
          } catch (cacheErr) {
            console.warn(`[content-kernel] cache store failed: ${cacheErr.message}`);
          }
        }

        if (this.cache && this.cache.enabled) {
          try {
            await this.cache.storeText(paperKey, extracted.fullText || extracted.text || '', {
              source: candidate.source,
              source_url: candidate.url,
              pinned: false
            });
          } catch (cacheErr) {
            console.warn(`[content-kernel] cache text failed: ${cacheErr.message}`);
          }
        }

        if (this.cache && this.cache.enabled) {
          try {
            await this.cache.storeSections(paperKey, chunked.sections, { pinned: false });
            await this.cache.storeChunks(paperKey, chunked.chunks, { pinned: false });
          } catch (cacheErr) {
            console.warn(`[content-kernel] cache sections/chunks failed: ${cacheErr.message}`);
          }
        }

        return {
          paper_key: paperKey,
          identifier,
          identifier_type: identifierType,
          cached: false,
          source: candidate.source,
          source_url: result.url,
          variant: result.variant,
          mime_type: result.mimeType,
          size_bytes: result.size,
          content_hash: result.hash,
          ...extracted,
          sections: chunked.sections,
          chunks: chunked.chunks
        };
      } catch (err) {
        // Congestion/abort is a property of the whole request, not of this
        // candidate URL. Trying every remaining candidate after the shared
        // fetch queue or memory guard says stop would only multiply the load.
        if (['ABORTED', 'FETCH_QUEUE_FULL', 'MEMORY_PRESSURE', 'SHUTTING_DOWN'].includes(err?.code)) throw err;
        lastError = err;
        console.warn(`[content-kernel] failed to fetch ${candidate.url}: ${err.message}`);
      }
    }

    return {
      paper_key: paperKey,
      identifier,
      identifier_type: identifierType,
      error: lastError ? lastError.message : 'All sources failed',
      candidates,
      lastError: lastError ? { code: lastError.code || 'FETCH_FAILED', message: lastError.message } : null
    };
  }

  async getSections(args = {}) {
    throwIfAborted(args.signal || null);
    const paperKey = String(args.paper_key || '').trim();
    if (!paperKey) {
      const identifier = String(args.identifier || '').trim();
      if (!identifier) throw new Error('paper_key or identifier is required');
      return this.fetchContent({ ...args, identifier });
    }

    if (!this.cache || !this.cache.enabled) {
      throw new Error('Cache not available');
    }

    const cached = this.cache.findPaper(paperKey);
    if (!cached.sections || cached.sections.length === 0) {
      const text = cached.text && cached.text.length > 0 ? await this.cache.readText(cached.text[0].id) : null;
      if (text) {
        const sections = splitTextIntoSections(text.data);
        const chunked = sectionChunker({ sections: sections.map(s => ({ heading: s.heading, text: s.text })) });
        await this.cache.storeSections(paperKey, chunked.sections, { pinned: false });
        await this.cache.storeChunks(paperKey, chunked.chunks, { pinned: false });
        return { paper_key: paperKey, cached: true, sections: chunked.sections, chunks: chunked.chunks };
      }
      throw new Error('No content found for this paper key');
    }

        const entry = cached.sections[0];
        const data = await this.cache.readJson(entry.id);
    if (!data) throw new Error('Failed to read cached sections');

    const chunks = cached.chunks && cached.chunks.length > 0 ? await this.cache.readJson(cached.chunks[0].id) : { data: [] };

    return { paper_key: paperKey, cached: true, sections: data.data, chunks: chunks.data || [] };
  }

  async _extract(buffer, variant, sourceUrl) {
    if (canExtractPdf(variant)) {
      return extractPdfText(buffer);
    }
    if (canExtractHtml(variant)) {
      return extractHtmlPaper(buffer.toString('utf8'), sourceUrl);
    }
    if (canExtractXml(variant)) {
      return extractXmlPaper(buffer.toString('utf8'), sourceUrl);
    }
    if (canExtractTei(variant)) {
      return extractTei(buffer.toString('utf8'), sourceUrl);
    }

    const text = buffer.toString('utf8');
    return {
      text,
      fullText: text,
      sections: [{ heading: 'Full Text', text: text.slice(0, 50000) }],
      wordCount: text.split(/\s+/).filter(Boolean).length,
      sourceUrl,
      format: 'unknown'
    };
  }

  _detectType(identifier) {
    if (!identifier) return null;
    const s = identifier.trim();
    if (/^10\.\d{4,}\//.test(s)) return 'doi';
    if (/^(arxiv:)?\d{4}\.\d{4,5}(v\d+)?$/i.test(s)) return 'arxiv';
    if (/^W\d{9,}$/.test(s)) return 'openalex';
    return 'doi';
  }

  _deriveKey(identifier, identifierType) {
    if (identifierType === 'arxiv') {
      const m = identifier.match(/(\d{4}\.\d{4,5})/);
      return m ? m[1] : identifier;
    }
    return identifier;
  }
}
