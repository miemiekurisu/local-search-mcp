import { z } from 'zod';

// Paper tools are registered only when the caller supplies the paper kernels.
// They used to be advertised in docs and gated by ENABLE_PAPER_TOOLS, but the
// MCP server never registered them, so every call returned "unknown tool".
// Keeping the registration here also keeps the 8 core tools unchanged when the
// paper feature is off.

const PAPER_SEARCH_TIMEOUT_MS = Math.max(1000, Number(process.env.PAPER_SEARCH_TOOL_TIMEOUT_MS) || 180000);
const PAPER_RESEARCH_TIMEOUT_MS = Math.max(1000, Number(process.env.PAPER_RESEARCH_TOOL_TIMEOUT_MS) || 300000);
const PAPER_CONTENT_TIMEOUT_MS = Math.max(1000, Number(process.env.PAPER_CONTENT_TOOL_TIMEOUT_MS) || 180000);

const identifierSchema = z.string().min(1).describe('DOI (10.xxxx/...), arXiv id (2401.12345), OpenAlex id (W123...), Semantic Scholar CorpusId, or PMID');
const identifierTypeSchema = z.enum(['doi', 'arxiv', 'openalex', 'semantic_scholar', 'pubmed']).optional();
const sourcesSchema = z.array(z.string()).optional().describe('Optional source whitelist: openalex, semantic_scholar, arxiv, crossref, unpaywall');

export function registerPaperTools(server, {
  paperKernel,
  paperContentKernel,
  paperCacheStore,
  paperCacheCleanup
} = {}, helpers = {}) {
  const { jsonContent, wrapHandler, toolSignal, withTimeout, assertHeavyAllowed } = helpers;

  const runGuarded = async (extra, timeoutMs, fn) => {
    const { signal, dispose } = toolSignal(extra, timeoutMs);
    try {
      assertHeavyAllowed?.();
      return await withTimeout(fn(signal), timeoutMs);
    } finally {
      dispose();
    }
  };

  if (paperKernel) {
    server.registerTool('search_papers', {
      title: 'Search Academic Papers',
      description: 'Search OpenAlex, Semantic Scholar, arXiv and Crossref. Returns deduplicated, ranked papers with DOI/arXiv ids, open-access status and an artifact_ref.',
      inputSchema: {
        query: z.string().min(1).describe('Academic search query'),
        domain: z.string().optional().describe('Ranking domain, e.g. ai_ml'),
        sources: sourcesSchema,
        limit: z.number().int().min(1).max(100).optional(),
        year_from: z.number().int().min(1900).max(2200).optional(),
        year_to: z.number().int().min(1900).max(2200).optional(),
        open_access_only: z.boolean().optional()
      }
    }, wrapHandler(async (args, extra) => {
      return jsonContent(await runGuarded(extra, PAPER_SEARCH_TIMEOUT_MS, (signal) => paperKernel.searchPapers({ ...args, signal })));
    }));

    server.registerTool('lookup_paper', {
      title: 'Lookup Paper',
      description: 'Resolve a DOI/arXiv/OpenAlex/Semantic Scholar/PMID identifier to merged paper metadata.',
      inputSchema: {
        identifier: identifierSchema,
        identifier_type: identifierTypeSchema,
        sources: sourcesSchema
      }
    }, wrapHandler(async (args, extra) => {
      return jsonContent(await runGuarded(extra, PAPER_SEARCH_TIMEOUT_MS, (signal) => paperKernel.lookupPaper({ ...args, signal })));
    }));

    server.registerTool('expand_paper_citations', {
      title: 'Expand Paper Citations',
      description: 'Expand references and/or citing papers for a paper, with citation edges and an artifact_ref.',
      inputSchema: {
        identifier: identifierSchema,
        direction: z.enum(['references', 'cited_by', 'both']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        sources: sourcesSchema
      }
    }, wrapHandler(async (args, extra) => {
      return jsonContent(await runGuarded(extra, PAPER_SEARCH_TIMEOUT_MS, (signal) => paperKernel.expandPaperCitations({ ...args, signal })));
    }));

    server.registerTool('find_open_access', {
      title: 'Find Open Access Version',
      description: 'Find an open-access PDF/landing page for a paper via Unpaywall and other sources.',
      inputSchema: { identifier: identifierSchema }
    }, wrapHandler(async (args, extra) => {
      return jsonContent(await runGuarded(extra, PAPER_SEARCH_TIMEOUT_MS, (signal) => paperKernel.findOpenAccess({ ...args, signal })));
    }));

    server.registerTool('research_papers', {
      title: 'Research Papers',
      description: 'Multi-query academic research: generates query families, ranks key papers, builds citation clusters and an evidence summary.',
      inputSchema: {
        research_question: z.string().min(1).describe('Research question'),
        domain: z.string().optional(),
        year_from: z.number().int().min(1900).max(2200).optional(),
        year_to: z.number().int().min(1900).max(2200).optional(),
        budget: z.object({
          max_queries: z.number().int().min(1).max(10).optional(),
          max_papers: z.number().int().min(1).max(200).optional(),
          max_citation_expansions: z.number().int().min(0).max(50).optional()
        }).optional()
      }
    }, wrapHandler(async (args, extra) => {
      return jsonContent(await runGuarded(extra, PAPER_RESEARCH_TIMEOUT_MS, (signal) => paperKernel.researchPapers({ ...args, signal })));
    }));
  }

  if (paperContentKernel) {
    server.registerTool('locate_paper_content', {
      title: 'Locate Paper Content',
      description: 'Locate candidate open-access full-text URLs (PDF/HTML/XML/TEI) for a paper.',
      inputSchema: {
        identifier: identifierSchema,
        identifier_type: identifierTypeSchema
      }
    }, wrapHandler(async (args, extra) => {
      return jsonContent(await runGuarded(extra, PAPER_SEARCH_TIMEOUT_MS, (signal) => paperContentKernel.locateContent({ ...args, signal })));
    }));

    server.registerTool('fetch_paper_content', {
      title: 'Fetch Paper Content',
      description: 'Download, extract and section a paper full text, using the cache when available. Bounded by PAPER_FETCH_MAX_BYTES.',
      inputSchema: {
        identifier: identifierSchema,
        identifier_type: identifierTypeSchema,
        paper_key: z.string().optional().describe('Reuse a stable cache key instead of deriving one from the identifier')
      }
    }, wrapHandler(async (args, extra) => {
      return jsonContent(await runGuarded(extra, PAPER_CONTENT_TIMEOUT_MS, (signal) => paperContentKernel.fetchContent({ ...args, signal })));
    }));

    server.registerTool('get_paper_sections', {
      title: 'Get Paper Sections',
      description: 'Read cached sections/chunks for a paper_key (or fetch by identifier when no cache entry exists).',
      inputSchema: {
        paper_key: z.string().optional(),
        identifier: identifierSchema.optional(),
        identifier_type: identifierTypeSchema
      }
    }, wrapHandler(async (args, extra) => {
      return jsonContent(await runGuarded(extra, PAPER_CONTENT_TIMEOUT_MS, (signal) => paperContentKernel.getSections({ ...args, signal })));
    }));
  }

  if (paperCacheStore) {
    server.registerTool('paper_cache_stats', {
      title: 'Paper Cache Stats',
      description: 'Return paper cache item/byte counts by variant, pinned and expired totals.',
      inputSchema: {}
    }, wrapHandler(async () => jsonContent(paperCacheStore.stats())));

    if (paperCacheCleanup) {
      server.registerTool('paper_cache_cleanup', {
        title: 'Paper Cache Cleanup',
        description: 'Run paper cache cleanup (dry-run by default): tmp files, expired entries, raw quota and total byte quota.',
        inputSchema: {
          dry_run: z.boolean().optional().describe('Default true: report what would be removed without deleting')
        }
      }, wrapHandler(async (args) => {
        return jsonContent(await paperCacheCleanup.cleanup(args?.dry_run !== false));
      }));
    }
  }
}
