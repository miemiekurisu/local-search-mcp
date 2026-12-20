// pdf-parse v2 exposes a PDFParse class, not a default callable. The previous
// default-import path made `parse` undefined at runtime, so every paper PDF
// failed with "parse is not a function" while unit tests still passed against
// a mock that provided both shapes. Keep the module import cached, but always
// construct and destroy one parser per document: PDF.js holds a worker/document
// object that must be released on a 3.7 GB host.
let pdfParseModule = null;

async function getPdfParseModule() {
  if (!pdfParseModule) pdfParseModule = await import('pdf-parse');
  return pdfParseModule;
}

export async function extractPdfText(buffer) {
  const mod = await getPdfParseModule();
  if (typeof mod.PDFParse !== 'function') {
    throw Object.assign(new Error('pdf-parse module does not expose PDFParse'), {
      code: 'PDF_PARSER_UNAVAILABLE'
    });
  }

  const parser = new mod.PDFParse({ data: buffer, verbosity: 0 });
  try {
    const textResult = await parser.getText();
    // Metadata is optional: a malformed info dictionary must not discard text
    // that was already extracted.
    const info = await parser.getInfo().catch(() => null);
    const meta = info?.info || {};
    return {
      text: textResult?.text || '',
      pages: textResult?.total || info?.total || 0,
      metadata: {
        title: meta.Title || null,
        author: meta.Author || null,
        subject: meta.Subject || null,
        keywords: meta.Keywords || null,
        producer: meta.Producer || null,
        creator: meta.Creator || null,
        creationDate: meta.CreationDate || null
      },
      version: null
    };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

export function canExtract(variant) {
  return variant === 'raw/pdf';
}
