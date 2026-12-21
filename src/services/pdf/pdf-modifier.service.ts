/**
 * PDF Modifier Service
 *
 * Service for safely modifying PDF files using pdf-lib
 * Handles metadata modifications, structure changes, and backup/rollback
 */

import { PDFDocument, PDFName, PDFString, PDFHexString, PDFBool, PDFDict, PDFArray, PDFRef, PDFNumber, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import * as fs from 'fs/promises';
import * as path from 'path';
import { XMLParser, XMLBuilder } from 'fast-xml-parser';
import { logger } from '../../lib/logger';
import { decodePageContent as decodePageContentShared, pageContentMcids } from './pdf-content-stream-io';
import type { AuditIssue } from '../audit/base-audit.service';
import { setTableSummaryAttribute } from './table-attributes';

// Minimal valid XMP skeleton with pdfuaid and dc namespaces pre-declared
const MINIMAL_XMP_TEMPLATE = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/"
      xmlns:dc="http://purl.org/dc/elements/1.1/"
      xmlns:xmp="http://ns.adobe.com/xap/1.0/">
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

/**
 * Escapes a literal PDF string's special characters per PDF32000-1:2008
 * SS7.3.4.2. pdf-lib's own PDFString.of(...)/copyBytesInto does NOT do this
 * -- confirmed by reading its source, which says plainly "for simplicity, we
 * will not bother escaping [parens]" and writes the JS string's bytes
 * verbatim between the `(`/`)` delimiters. That is only safe when the value
 * has no unescaped, unbalanced parens of its own. AI-generated free text
 * (alt text, ActualText, table summaries) routinely does -- confirmed as the
 * real root cause of a live incident: X1.pdf's remediated
 * output had a Figure's /Alt text containing a literal, unescaped "(" with
 * no matching close, producing a genuinely invalid PDF string. pdf-lib's own
 * loader choked on it on a LATER round's reload and silently dropped the
 * entire 50-object compressed object stream it lived in -- including three
 * unrelated structure elements, which is what made PAC 2026 refuse to even
 * open the file ("Invalid kid in structure element"). Any free text written
 * via PDFString.of(...) anywhere in this file must go through this first.
 */
function escapePdfString(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Returns true if the string looks like a filename, UUID, or other non-meaningful title.
 * Used to decide whether to replace the existing title with a derived one.
 *
 * Real incident (T1.pdf, 2026-11-09): /Info/
 * Title was "9780306406157_PRINT.indd" -- the original InDesign export
 * filename, non-empty so the bare "does a title exist" check never fired,
 * and PAC flagged "Display of document title in window title" (Matterhorn
 * 06-001). The original extension list (pdf/docx?/txt/epub) only covered
 * document-format source filenames, never the design-tool export formats
 * (.indd/.ai/.psd/.eps/.idml) that routinely leak into /Info/Title from
 * InDesign/Illustrator/Photoshop/QuarkXPress PDF exports -- the same class
 * of bug, not a one-off.
 */
export function isFilenameLike(title: string): boolean {
  // UUID pattern (with or without hyphens)
  if (/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(title)) return true;
  // Looks like a filename: contains extension, underscores/hyphens only, or is all digits
  if (/\.(pdf|docx?|txt|epub|indd|idml|ai|psd|eps|qxp)$/i.test(title)) return true;
  // Short alphanumeric code (e.g. "9791090636071")
  if (/^\d{10,}$/.test(title)) return true;
  return false;
}

/**
 * isFilenameLike plus two rules that only make sense for a document title,
 * so they are kept out of isGenericOrPlaceholderAlt (alt text such as
 * "Barcode for ISBN 9780306406157" is real, authored alt text):
 * - an ISBN-13 anywhere in it: a book title never contains its own ISBN, a
 *   production file name usually does;
 * - underscore-joined tokens with a long digit run and no spaces, e.g.
 *   "Name_123456_Title" (QC finding F-01: the job file stem landed in the
 *   title bar). Matches measure.py's own title_looks_like_filename rule.
 */
export function isFilenameLikeTitle(title: string): boolean {
  if (isFilenameLike(title)) return true;
  if (/(?:^|\D)97[89]\d{10}(?:\D|$)/.test(title)) return true;
  if (!/\s/.test(title) && title.includes('_') && /\d{5,}/.test(title)) return true;
  return false;
}

// Exact/whole-phrase match (with an optional trailing period) against bare
// generic placeholder words -- same list and matching discipline as
// pdf-alttext.validator.ts's own GENERIC_ALT_TEXT (duplicated rather than
// imported: that field is a private class member, and this check needs to
// stay a cheap, pure string function callable from setAltText below with no
// class instantiation). A genuinely descriptive phrase that happens to
// CONTAIN one of these words ("a graphic showing quarterly revenue") is
// never caught by this -- only alt text that amounts to essentially
// nothing but the bare term.
const GENERIC_ALT_TEXT_WORDS = ['image', 'figure', 'photo', 'picture'];
const IMAGE_FILENAME_PATTERN = /\.(jpe?g|png|gif|bmp|webp|svg|tiff?|heic|raw)$/i;

/**
 * Returns true when existing alt text is safe to overwrite automatically
 * without operator review -- empty/whitespace-only, a bare generic
 * placeholder word, or a leaked image/UUID filename (isFilenameLike covers
 * document-filename-like strings; IMAGE_FILENAME_PATTERN covers the far
 * more common case of an IMAGE filename leaking into alt text, e.g.
 * "DSC_0042.jpg"). Anything else is treated as real, possibly
 * publisher-authored content setAltText must not silently replace -- see
 * its own doc comment for the incident (T2/T3: ~100 of T3's 311 existing
 * alt texts were being overwritten by AI "improvements," confirmed via
 * measure.py's source_alt_lost).
 */
export function isGenericOrPlaceholderAlt(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  const normalized = trimmed.toLowerCase().replace(/[.!]+$/, '');
  if (GENERIC_ALT_TEXT_WORDS.includes(normalized)) return true;
  if (IMAGE_FILENAME_PATTERN.test(trimmed)) return true;
  if (isFilenameLike(trimmed)) return true;
  return false;
}

/**
 * Apply key-value patches to an XMP XML string by direct string insertion
 * into the rdf:Description element. Used only on MINIMAL_XMP_TEMPLATE (known-clean).
 */
function applyXmpPatchesToTemplate(xmpXml: string, patches: Record<string, string>): string {
  let result = xmpXml;
  for (const [key, value] of Object.entries(patches)) {
    const ns = key.split(':')[0];
    const localName = key.split(':')[1];
    const escapedValue = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // Replace existing attribute if present, otherwise insert before closing >
    const attrRegex = new RegExp(`${ns}:${localName}="[^"]*"`);
    if (attrRegex.test(result)) {
      result = result.replace(attrRegex, `${ns}:${localName}="${escapedValue}"`);
    } else {
      result = result.replace('    </rdf:Description>', `      <${key}>${escapedValue}</${key}>\n    </rdf:Description>`);
    }
  }
  return result;
}

const XMP_META_NAMESPACE_URI = 'adobe:ns:meta/';
const RDF_NAMESPACE_URI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';

/**
 * Finds a direct child element by its declared XML namespace URI rather than
 * its literal prefix -- an XML namespace prefix is just a local alias bound
 * via its own xmlns declaration, so a perfectly valid XMP packet is free to
 * use e.g. `<meta:xmpmeta xmlns:meta="adobe:ns:meta/">` instead of the
 * conventional `<x:xmpmeta xmlns:x="...">`. CodeRabbit finding on PR #605,
 * confirmed real: the first version of this fix hardcoded the literal keys
 * 'x:xmpmeta'/'rdf:RDF', which would misclassify any such (valid, if
 * unconventional) document as unparseable garbage -- and since that routes
 * into the MINIMAL_XMP_TEMPLATE fallback, it would have DELETED the
 * document's real title/author/copyright/custom metadata, a worse outcome
 * than the silent no-op this PR set out to fix.
 */
function findChildByNamespaceUri(node: Record<string, unknown>, nsUri: string): Record<string, unknown> | undefined {
  for (const [key, value] of Object.entries(node)) {
    if (!key.includes(':') || key.startsWith('@_')) continue;
    const prefix = key.split(':')[0];
    const candidate = value as Record<string, unknown> | undefined;
    if (candidate && typeof candidate === 'object' && candidate[`@_xmlns:${prefix}`] === nsUri) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Writes a plain-string patch value into an XMP property on `target`,
 * preserving an existing rdf:Alt (language-alternative) container's OTHER
 * entries when the property is already one -- CodeRabbit finding,
 * confirmed real: dc:title (deriveAndSetTitle's own call to writeXmpStream)
 * is conventionally structured as
 * `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">...</rdf:li></rdf:Alt></dc:title>`,
 * not a plain string -- confirmed on the real T5.pdf
 * XMP. Blindly doing `target[key] = value` would replace the whole rdf:Alt
 * structure with a bare string, silently dropping every OTHER language
 * alternative a real document might carry.
 *
 * Updates the "x-default" rdf:li (or the first one, if none is tagged
 * x-default) in place when the existing value looks like an rdf:Alt
 * container; otherwise falls back to a plain assignment (the property
 * didn't exist yet, or isn't in a recognizable Alt shape).
 */
function setXmpPropertyValue(target: Record<string, unknown>, key: string, value: string): void {
  const existing = target[key];
  if (existing && typeof existing === 'object' && !Array.isArray(existing) && 'rdf:Alt' in existing) {
    const alt = (existing as Record<string, unknown>)['rdf:Alt'];
    if (alt && typeof alt === 'object' && !Array.isArray(alt)) {
      const altObj = alt as Record<string, unknown>;
      const li = altObj['rdf:li'];
      const setLiValue = (entry: unknown): unknown => {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          return { ...(entry as Record<string, unknown>), '#text': value };
        }
        return value;
      };
      if (Array.isArray(li)) {
        const idx = li.findIndex(
          item => typeof item === 'object' && item !== null && (item as Record<string, unknown>)['@_xml:lang'] === 'x-default'
        );
        const targetIdx = idx >= 0 ? idx : 0;
        if (li.length > 0) {
          li[targetIdx] = setLiValue(li[targetIdx]);
          return;
        }
      } else if (li !== undefined) {
        altObj['rdf:li'] = setLiValue(li);
        return;
      }
    }
  }
  target[key] = value;
}

/**
 * Result of a PDF modification operation
 */
export interface ModificationResult {
  /** Whether the modification was successful */
  success: boolean;
  /** Human-readable description of the change */
  description: string;
  /** File path where change was made (if applicable) */
  filePath?: string;
  /** Page number where change was made (if applicable) */
  pageNumber?: number;
  /** JSON or text representation before modification */
  before?: string;
  /** JSON or text representation after modification */
  after?: string;
  /** Error message if modification failed */
  error?: string;
}

/**
 * XMP metadata structure for accessibility
 */
export interface XMPMetadata {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  creator?: string;
  producer?: string;
  marked?: boolean; // PDF/UA requirement
}

/**
 * Validation result for PDF documents
 */
export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Service for modifying PDF files
 */
export class PdfModifierService {
  private backupDir: string;

  constructor(backupDir: string = '/tmp/pdf-backups') {
    this.backupDir = backupDir;
  }

  /**
   * Load a PDF document from buffer
   */
  async loadPDF(buffer: Buffer): Promise<PDFDocument> {
    try {
      logger.info('Loading PDF document', {
        bufferSize: buffer.length,
        bufferSizeMB: (buffer.length / 1024 / 1024).toFixed(2),
      });

      const pdfDoc = await PDFDocument.load(buffer, {
        updateMetadata: false, // Don't automatically update metadata
        ignoreEncryption: true, // Handle encrypted PDFs if possible
        throwOnInvalidObject: false, // Be lenient with invalid objects
      });

      logger.info('PDF document loaded successfully', {
        pages: pdfDoc.getPageCount(),
      });

      return pdfDoc;
    } catch (error) {
      logger.error('Failed to load PDF document', {
        message: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack : undefined,
        errorType: error?.constructor?.name,
        errorDetails: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        bufferSize: buffer.length,
        bufferSizeMB: (buffer.length / 1024 / 1024).toFixed(2),
      });
      throw new Error(`Failed to load PDF: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Save a PDF document to buffer.
   *
   * Includes a post-save round-trip integrity check. Real, confirmed
   * incident: pdf-lib's own loader can silently drop every object packed
   * into one of its compressed /ObjStm containers on a LATER load, with
   * only a console warning -- no thrown error -- if it judges any one
   * object inside that container unparseable (seen live: a single genuinely
   * invalid PDFString -- see escapePdfString's own doc comment -- took 50
   * unrelated objects down with it, 3 of them structure elements, which is
   * what made X1.pdf's remediated output fail PAC 2026
   * outright: "Invalid kid in structure element"). Since every save here
   * uses useObjectStreams, and every later round reloads whatever this
   * method just wrote, that loss would otherwise propagate silently and
   * permanently through every subsequent round. Reload what we just wrote
   * and compare object counts -- a generic, cheap check that needs no
   * structure-tree-specific knowledge, since any silent object loss on
   * save necessarily shows up as a smaller reloaded count. Falls back to
   * useObjectStreams: false (larger output, not known to exhibit this
   * defect) on mismatch; throws rather than returning a buffer that's
   * already been shown to lose objects.
   */
  async savePDF(doc: PDFDocument): Promise<Buffer> {
    const expectedObjectCount = doc.context.enumerateIndirectObjects().length;

    const saveAndVerify = async (useObjectStreams: boolean): Promise<Buffer | null> => {
      const pdfBytes = await doc.save({
        useObjectStreams,
        addDefaultPage: false,  // Don't add extra pages
        updateFieldAppearances: true, // Update form fields if present
      });

      const reloaded = await PDFDocument.load(pdfBytes, {
        updateMetadata: false,
        ignoreEncryption: true,
        throwOnInvalidObject: false,
      });
      const actualObjectCount = reloaded.context.enumerateIndirectObjects().length;

      if (actualObjectCount < expectedObjectCount) {
        logger.warn('PDF save round-trip lost objects', {
          useObjectStreams, expectedObjectCount, actualObjectCount,
        });
        return null;
      }
      return Buffer.from(pdfBytes);
    };

    try {
      const withStreams = await saveAndVerify(true);
      if (withStreams) {
        logger.info('PDF document saved successfully', { size: withStreams.length });
        return withStreams;
      }

      logger.warn('Retrying PDF save with useObjectStreams: false after a round-trip object-count mismatch');
      const withoutStreams = await saveAndVerify(false);
      if (withoutStreams) {
        logger.info('PDF document saved successfully on retry (useObjectStreams: false)', { size: withoutStreams.length });
        return withoutStreams;
      }

      throw new Error(
        `Save round-trip lost objects even without useObjectStreams (expected ${expectedObjectCount} objects) -- refusing to return a corrupted buffer`
      );
    } catch (error) {
      logger.error('Failed to save PDF document', { error });
      throw new Error(`Failed to save PDF: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Validate a PDF buffer
   */
  async validatePDF(buffer: Buffer): Promise<ValidationResult> {
    const result: ValidationResult = {
      valid: true,
      errors: [],
      warnings: [],
    };

    try {
      // Basic validation - can we load it?
      await this.loadPDF(buffer);

      // Check file size
      if (buffer.length === 0) {
        result.valid = false;
        result.errors.push('PDF file is empty');
      }

      // Check PDF header
      const header = buffer.slice(0, 8).toString('utf-8');
      if (!header.startsWith('%PDF-')) {
        result.valid = false;
        result.errors.push('Invalid PDF header');
      }

      // Size warnings
      const sizeMB = buffer.length / (1024 * 1024);
      if (sizeMB > 100) {
        result.warnings.push(`Large PDF file: ${sizeMB.toFixed(2)} MB`);
      }

      logger.info('PDF validation complete', { valid: result.valid, errors: result.errors.length, warnings: result.warnings.length });
    } catch (error) {
      result.valid = false;
      result.errors.push(`Validation error: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }

    return result;
  }

  /**
   * Add or update document language
   * Tier 1 Handler - PDF-NO-LANGUAGE
   */
  async addLanguage(doc: PDFDocument, lang: string = 'en'): Promise<ModificationResult> {
    try {
      const catalog = doc.catalog;

      // Get current language if exists
      const currentLang = catalog.get(PDFName.of('Lang'));
      const before = currentLang ? currentLang.toString() : 'Not set';

      // Set language in catalog using public API
      const langName = PDFName.of('Lang');
      const langValue = PDFString.of(escapePdfString(lang));

      catalog.set(langName, langValue);

      // Verify it was set
      const verify = catalog.get(langName);
      logger.info('Language set verification', {
        lang,
        before,
        after: verify ? verify.toString() : 'NOT SET',
      });

      return {
        success: true,
        description: `Set document language to '${lang}'`,
        before,
        after: lang,
      };
    } catch (error) {
      logger.error('Failed to add language', {
        error: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
        lang
      });
      return {
        success: false,
        description: 'Failed to add language',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Add or update document title
   * Tier 1 Handler - PDF-NO-TITLE
   */
  async addTitle(doc: PDFDocument, title: string): Promise<ModificationResult> {
    try {
      // Get current title if exists
      const currentTitle = doc.getTitle();
      const before = currentTitle || 'Not set';

      // Set title
      doc.setTitle(title);

      const after = title;

      logger.info('Added title to PDF metadata', { title, before, after });

      return {
        success: true,
        description: `Set document title to '${title}'`,
        before,
        after,
      };
    } catch (error) {
      logger.error('Failed to add title', { error, title });
      return {
        success: false,
        description: 'Failed to add title',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Add or update XMP metadata stream
   * Tier 1 Handler - PDF-NO-METADATA
   */
  async addMetadata(doc: PDFDocument, metadata?: XMPMetadata): Promise<ModificationResult> {
    try {
      const before: Record<string, string> = {
        title: doc.getTitle() || 'Not set',
        author: doc.getAuthor() || 'Not set',
        subject: doc.getSubject() || 'Not set',
        keywords: doc.getKeywords() || 'Not set',
        creator: doc.getCreator() || 'Not set',
        producer: doc.getProducer() || 'Not set',
      };

      // Set metadata fields
      if (metadata?.title) doc.setTitle(metadata.title);
      if (metadata?.author) doc.setAuthor(metadata.author);
      if (metadata?.subject) doc.setSubject(metadata.subject);
      if (metadata?.keywords) {
        // Convert keywords string to array (split by comma, semicolon, or wrap single string)
        const keywordsArray = metadata.keywords.includes(',') || metadata.keywords.includes(';')
          ? metadata.keywords.split(/[,;]/).map(k => k.trim()).filter(k => k.length > 0)
          : [metadata.keywords];
        doc.setKeywords(keywordsArray);
      }
      if (metadata?.creator) doc.setCreator(metadata.creator);
      if (metadata?.producer) doc.setProducer(metadata.producer);

      // Set marked flag for PDF/UA compliance
      // IMPORTANT: Only set MarkInfo.Marked if a real tag tree exists
      if (metadata?.marked !== undefined) {
        const catalog = doc.catalog;

        // Preserve existing MarkInfo dictionary and merge new values
        let markInfo = catalog.get(PDFName.of('MarkInfo'));
        if (!markInfo || !(markInfo instanceof PDFDict)) {
          // Create new MarkInfo only if none exists
          markInfo = doc.context.obj({});
          catalog.set(PDFName.of('MarkInfo'), markInfo);
        }

        // Update only the Marked field, preserving other fields like Suspects, UserProperties
        (markInfo as PDFDict).set(PDFName.of('Marked'), metadata.marked ? PDFBool.True : PDFBool.False);
      }

      const after: Record<string, string> = {
        title: doc.getTitle() || 'Not set',
        author: doc.getAuthor() || 'Not set',
        subject: doc.getSubject() || 'Not set',
        keywords: doc.getKeywords() || 'Not set',
        creator: doc.getCreator() || 'Not set',
        producer: doc.getProducer() || 'Not set',
      };

      logger.info('Added metadata to PDF', { before, after });

      return {
        success: true,
        description: 'Updated PDF metadata',
        before: JSON.stringify(before, null, 2),
        after: JSON.stringify(after, null, 2),
      };
    } catch (error) {
      logger.error('Failed to add metadata', { error, metadata });
      return {
        success: false,
        description: 'Failed to add metadata',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Add or update creator information
   * Tier 1 Handler - PDF-NO-CREATOR
   */
  async addCreator(doc: PDFDocument, creator: string = 'Ninja Accessibility Platform'): Promise<ModificationResult> {
    try {
      const before = doc.getCreator() || 'Not set';

      // Set creator
      doc.setCreator(creator);

      // Also set producer if not set
      if (!doc.getProducer()) {
        doc.setProducer('Ninja PDF Remediation Engine');
      }

      const after = doc.getCreator() || creator;

      logger.info('Added creator to PDF metadata', { creator, before, after });

      return {
        success: true,
        description: `Set document creator to '${creator}'`,
        before,
        after,
      };
    } catch (error) {
      logger.error('Failed to add creator', { error, creator });
      return {
        success: false,
        description: 'Failed to add creator',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Set Marked flag to indicate PDF is tagged for accessibility
   * Tier 1 Handler - MATTERHORN-01-001
   */
  async setMarkedFlag(doc: PDFDocument, marked: boolean = true): Promise<ModificationResult> {
    try {
      const catalog = doc.catalog;

      // Get or create MarkInfo dictionary
      let markInfo = catalog.get(PDFName.of('MarkInfo'));
      if (!markInfo || !(markInfo instanceof PDFDict)) {
        markInfo = doc.context.obj({});
        catalog.set(PDFName.of('MarkInfo'), markInfo);
      }

      const before = (markInfo as PDFDict).get(PDFName.of('Marked'))?.toString() || 'Not set';

      // Set Marked flag in MarkInfo dictionary
      (markInfo as PDFDict).set(PDFName.of('Marked'), marked ? PDFBool.True : PDFBool.False);

      const after = marked ? 'true' : 'false';

      logger.info('Set Marked flag in MarkInfo dictionary', { marked, before, after });

      return {
        success: true,
        description: `Set Marked flag to ${marked} (indicates PDF is tagged for accessibility)`,
        before,
        after,
      };
    } catch (error) {
      logger.error('Failed to set Marked flag', { error, marked });
      return {
        success: false,
        description: 'Failed to set Marked flag',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Set DisplayDocTitle flag to show document title in window title bar.
   * Wired to MATTERHORN-07-001/07-002 (ViewerPreferences/DisplayDocTitle
   * missing or false) in ai-analysis.service.ts's live dispatch -- NOT
   * '01-002', despite that code appearing in a few older comments/constants
   * elsewhere in the codebase (pdf-fix-classification.ts,
   * pdf-auto-remediation.service.ts, change-logging.helpers.ts). Confirmed
   * against the real Matterhorn 1.1 catalog (matterhorn-1.1.data.ts):
   * '01-002' is "Real content is marked as artifact", an unrelated
   * condition -- those other references are a pre-existing mislabeling in a
   * separate, not-currently-live-for-this-flow remediation subsystem
   * (pdf-remediation.controller.ts's plan-based endpoints), left as-is here
   * since fixing them is out of scope for wiring up the live dispatch path.
   */
  async setDisplayDocTitle(doc: PDFDocument, display: boolean = true): Promise<ModificationResult> {
    try {
      const catalog = doc.catalog;

      // Get or create ViewerPreferences dictionary
      let viewerPrefs = catalog.get(PDFName.of('ViewerPreferences'));
      if (!viewerPrefs || !(viewerPrefs instanceof PDFDict)) {
        viewerPrefs = doc.context.obj({});
        catalog.set(PDFName.of('ViewerPreferences'), viewerPrefs);
      }

      const before = (viewerPrefs as PDFDict).get(PDFName.of('DisplayDocTitle'))?.toString() || 'Not set';

      // Set DisplayDocTitle in ViewerPreferences
      (viewerPrefs as PDFDict).set(PDFName.of('DisplayDocTitle'), display ? PDFBool.True : PDFBool.False);

      const after = display ? 'true' : 'false';

      logger.info('Set DisplayDocTitle in ViewerPreferences', { display, before, after });

      return {
        success: true,
        description: `Set DisplayDocTitle to ${display} (document title shown in window)`,
        before,
        after,
      };
    } catch (error) {
      logger.error('Failed to set DisplayDocTitle', { error, display });
      return {
        success: false,
        description: 'Failed to set DisplayDocTitle',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Set Suspects flag to false (no suspected accessibility problems)
   * Tier 1 Handler - MATTERHORN-01-005
   */
  async setSuspectsFlag(doc: PDFDocument, suspects: boolean = false): Promise<ModificationResult> {
    try {
      const catalog = doc.catalog;

      // Get or create MarkInfo dictionary
      let markInfo = catalog.get(PDFName.of('MarkInfo'));
      if (!markInfo || !(markInfo instanceof PDFDict)) {
        markInfo = doc.context.obj({});
        catalog.set(PDFName.of('MarkInfo'), markInfo);
      }

      const before = (markInfo as PDFDict).get(PDFName.of('Suspects'))?.toString() || 'Not set';

      // Set Suspects flag in MarkInfo
      (markInfo as PDFDict).set(PDFName.of('Suspects'), suspects ? PDFBool.True : PDFBool.False);

      const after = suspects ? 'true' : 'false';

      logger.info('Set Suspects flag in MarkInfo', { suspects, before, after });

      return {
        success: true,
        description: `Set Suspects flag to ${suspects} (no suspected accessibility problems)`,
        before,
        after,
      };
    } catch (error) {
      logger.error('Failed to set Suspects flag', { error, suspects });
      return {
        success: false,
        description: 'Failed to set Suspects flag',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Create a backup of the PDF buffer
   */
  async createBackup(buffer: Buffer, fileName: string): Promise<string> {
    try {
      // Ensure backup directory exists
      await fs.mkdir(this.backupDir, { recursive: true });

      // Create backup file path with timestamp
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupFileName = `${path.parse(fileName).name}_backup_${timestamp}.pdf`;
      const backupPath = path.join(this.backupDir, backupFileName);

      // Write backup file
      await fs.writeFile(backupPath, buffer);

      logger.info('Created PDF backup', { backupPath, size: buffer.length });

      return backupPath;
    } catch (error) {
      logger.error('Failed to create backup', { error, fileName });
      throw new Error(`Failed to create backup: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Rollback to a backup file
   */
  async rollback(backupPath: string): Promise<Buffer> {
    try {
      const buffer = await fs.readFile(backupPath);

      logger.info('Rolled back to backup', { backupPath, size: buffer.length });

      return buffer;
    } catch (error) {
      logger.error('Failed to rollback', { error, backupPath });
      throw new Error(`Failed to rollback: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Delete a backup file
   */
  async deleteBackup(backupPath: string): Promise<void> {
    try {
      await fs.unlink(backupPath);
      logger.info('Deleted backup file', { backupPath });
    } catch (error) {
      logger.warn('Failed to delete backup', { error, backupPath });
      // Don't throw - backup cleanup is non-critical
    }
  }

  /**
   * Clean up old backups (older than specified days)
   */
  async cleanupOldBackups(daysToKeep: number = 7): Promise<number> {
    try {
      const files = await fs.readdir(this.backupDir);
      const now = Date.now();
      const maxAge = daysToKeep * 24 * 60 * 60 * 1000;
      let deletedCount = 0;

      for (const file of files) {
        const filePath = path.join(this.backupDir, file);
        const stats = await fs.stat(filePath);

        if (now - stats.mtimeMs > maxAge) {
          await fs.unlink(filePath);
          deletedCount++;
        }
      }

      logger.info('Cleaned up old backups', { deletedCount, daysToKeep });

      return deletedCount;
    } catch (error) {
      logger.warn('Failed to cleanup old backups', { error });
      return 0;
    }
  }

  /**
   * Every /Figure struct element in the document, in struct-tree traversal
   * order -- the same list resolveFigureForImage computes internally on
   * every call when no precomputedFigures is passed. Exposed so a caller
   * resolving MANY images against the same doc in one read-only pass (see
   * resolveFigureForImage's own doc comment) can compute this once and
   * reuse it instead of paying for the full traversal per image.
   */
  getAllFigureElements(doc: PDFDocument): PDFDict[] {
    try {
      const structTreeRoot = this.getStructTreeRoot(doc);
      if (!structTreeRoot) return [];
      return this.findStructureElementsByType(structTreeRoot, new Set(['Figure', 'figure']), doc.context);
    } catch {
      // A dangling/malformed PDFRef anywhere in the struct tree can make
      // doc.context.lookup throw mid-traversal. This is called ONCE, outside
      // the per-page Promise.all in image-extractor.service.ts's extraction
      // loop (see resolveFigureForImage's own doc comment on
      // precomputedFigures) -- unlike the old per-image call, there's no
      // per-page try/catch upstream to isolate a single bad reference, so an
      // uncaught throw here would reject the WHOLE document's extraction
      // instead of degrading to "no Figures found" for this call.
      // resolveFigureForImage already treats an empty list the same as "no
      // structure tree" (returns null, never guesses), so [] is safe here.
      return [];
    }
  }

  /**
   * Resolve the /Figure struct element for a given imageId (format
   * "img_p{page}_{index}_{xObjectName}", the same id image-extractor.service.ts
   * builds for every image it surfaces) WITHOUT writing anything -- the
   * read-side counterpart to setAltText's own resolution below, reusing its
   * exact same page-filtering and MCID-exact-match logic
   * (findStructureElementsByType, resolveElementPageRef/resolvesToPageViaMcid,
   * findFigureByImageMcid).
   *
   * Exists so alt-text DETECTION (image-extractor.service.ts) and alt-text
   * WRITING (setAltText, below) can never disagree about which Figure a
   * given image resolves to. Before this, image-extractor.service.ts ran its
   * own separate, looser correlation (xObjectName forward-match, falling
   * back to the Nth "unmatched" Figure in whole-DOCUMENT traversal order
   * when that missed) -- which meant an MCID-bound Figure (the normal,
   * common tagging form, and what buildFigureFromImage itself produces) was
   * NEVER found by the forward xObjectName lookup and instead silently
   * borrowed alt text from an unrelated Figure elsewhere in the document.
   * Confirmed on real X2 data: a real audit reported zero alt-text
   * issues even though setAltText itself failed to resolve 104/224 of the
   * document's real images -- the two paths were measuring different,
   * disagreeing notions of "does this image have a Figure".
   *
   * Deliberately does NOT fall back to setAltText's own last-resort
   * `figuresOnPage[targetIndex]` positional match -- that heuristic is safe
   * for the WRITE path (a human has already reviewed and approved applying
   * a specific suggestion to a specific image) but unsafe for DETECTION: on
   * a page with exactly one real Figure and one genuinely untagged image, a
   * positional index match would deterministically re-attribute that one
   * Figure's alt text to whichever image happens to land at the matching
   * index -- a smaller-blast-radius (page-scoped, not document-scoped)
   * version of the exact bug this method exists to fix. Confirmed live by
   * this file's own regression test (image-extractor-alttext.test.ts):
   * re-adding this fallback here makes an untagged image incorrectly
   * inherit an unrelated Figure's alt text.
   *
   * Returns null on ANY resolution failure (no structure tree, no Figures,
   * no page match, no MCID match, no OBJR match) -- same "bail rather than
   * guess" discipline as setAltText itself; callers must treat null as "no
   * Figure for this image", never fall back to guessing one. Also returns
   * null (rather than throwing) on a dangling/malformed structure-tree
   * reference anywhere in resolution -- a single bad PDFRef degrades to "no
   * Figure for this image" instead of rejecting the caller's whole batch
   * (image-extractor.service.ts's extraction loop has no per-image try/catch
   * around this call when using a precomputedFigures list -- see below).
   *
   * Tries an exact MCID match first (findFigureByImageMcid -- the common,
   * marked-content-wrapped tagging form), then an exact OBJR match
   * (findFigureByObjr -- the direct-object-reference form some authoring
   * tools use instead of MCID-wrapping). A Figure is tagged one way or the
   * other, never both, so trying both in sequence is safe: the removed
   * resolveXObjectFromK/findXObjectNameByRef pair (before this method
   * existed) handled the OBJR form correctly but never found MCID-bound
   * Figures at all; this method's first version (MCID-only) fixed the
   * common case but dropped OBJR support entirely -- a real regression
   * caught by CodeRabbit review, fixed by adding both paths here instead of
   * picking one.
   *
   * `precomputedFigures` (optional): pass the result of getAllFigureElements
   * when resolving MANY images against the same doc in one read-only pass
   * (image-extractor.service.ts's own per-image extraction loop is exactly
   * this shape) -- without it, every call re-walks the ENTIRE struct tree
   * from scratch just to re-derive the same figures list, which is safe but
   * needlessly expensive: confirmed via direct timing that this cost is
   * real, not hypothetical -- extractImages() on X2's 1313 real
   * sub-images took ~18.5s wall-clock almost entirely attributable to this
   * traversal being repeated once per image instead of once per document.
   * Only safe to precompute for a read-only pass -- if anything mutates the
   * struct tree (e.g. buildFigureFromImage inserting new Figures) between
   * precomputing and using the list, the precomputed list will miss the
   * newly-inserted elements. Do not precompute across a mutation boundary.
   */
  resolveFigureForImage(doc: PDFDocument, imageId: string, precomputedFigures?: PDFDict[]): PDFDict | null {
    try {
      const structTreeRoot = this.getStructTreeRoot(doc);
      if (!structTreeRoot) return null;

      // Struct-tree-native ids from pdf-figure-structtree.validator.ts's own
      // struct-tree walk (figure_p{page}_mc{mcid}, or figure_p{page}_{index}
      // when the validator found no MCID to bind to) -- same shape setAltText
      // already handles (see that method's own comment for the CodeRabbit/
      // Codex finding this mirrors). Without this branch these ids fall
      // through to the img_p regex below, which never matches (no "img_p"
      // substring), silently defaulting targetPage to 1 and then returning
      // null outright from the idMatch check -- making this Figure
      // unreachable to any caller gated on a successful resolution (the
      // has-text guard and the PlacedPDF-origin guard in
      // retagDecorativeFigureAsArtifact, and figureOwnText) even though it
      // genuinely exists on its own page.
      const figureMc = imageId.match(/^figure_p(\d+)_mc(\d+)$/);
      const figureIdx = figureMc ? null : imageId.match(/^figure_p(\d+)_(\d+)$/);
      if (figureMc || figureIdx) {
        const targetPage = parseInt((figureMc ?? figureIdx!)[1], 10);
        const targetMcid = figureMc ? parseInt(figureMc[2], 10) : null;
        const figures = precomputedFigures ?? this.findStructureElementsByType(
          structTreeRoot,
          new Set(['Figure', 'figure']),
          doc.context
        );
        if (figures.length === 0) return null;
        let pageRef: PDFRef;
        try {
          pageRef = doc.getPage(targetPage - 1).ref;
        } catch {
          return null;
        }
        const figuresOnPage = figures.filter(fig => {
          const pg = this.resolveElementPageRef(fig, doc);
          if (pg) return pg.toString() === pageRef.toString();
          return this.resolvesToPageViaMcid(fig, doc, targetPage);
        });
        return targetMcid !== null
          ? figuresOnPage.find(f => this.structElemHasMcid(f, targetMcid)) ?? null
          : figuresOnPage[parseInt(figureIdx![2], 10)] ?? null;
      }

      const match = imageId.match(/img_p(\d+)_(\d+)/);
      const targetPage = match ? parseInt(match[1], 10) : 1;

      const figures = precomputedFigures ?? this.findStructureElementsByType(
        structTreeRoot,
        new Set(['Figure', 'figure']),
        doc.context
      );
      if (figures.length === 0) return null;

      let pageRef: PDFRef;
      try {
        pageRef = doc.getPage(targetPage - 1).ref;
      } catch {
        return null;
      }
      const figuresOnPage = figures.filter(fig => {
        const pg = this.resolveElementPageRef(fig, doc);
        if (pg) return pg.toString() === pageRef.toString();
        return this.resolvesToPageViaMcid(fig, doc, targetPage);
      });

      // The numeric slot is the occurrence ordinal (0-based) of this
      // specific invocation among every same-named XObject invocation on
      // the page -- image-extractor.service.ts's own ImageInfo.index (see
      // its doc comment), NOT a raw dict-entry counter. Required to
      // disambiguate a reused XObject resource invoked more than once on
      // one page; see mcidForXObject's own doc comment for the real
      // conflation bug this closes.
      const idMatch = imageId.match(/^img_p\d+_(\d+)_(.+)$/);
      if (!idMatch) return null;
      const occurrence = parseInt(idMatch[1], 10);
      const xObjectName = idMatch[2];

      return (
        this.findFigureByImageMcid(doc, figuresOnPage, targetPage, xObjectName, occurrence) ??
        this.findFigureByObjr(doc, figuresOnPage, targetPage, xObjectName, occurrence)
      );
    } catch {
      return null;
    }
  }

  /**
   * Effective /Lang for a Figure identified by `imageId` -- its own /Lang
   * if present, else climbing its /P ancestor chain (bounded depth 32,
   * mirroring resolveElementPageNumber's own bound in
   * structure-tag-inventory.service.ts) until StructTreeRoot, returning the
   * first one found. A figure in a differently-languaged pull-quote/caption
   * block can legitimately override the document default -- PDF32000
   * SS14.9.2's own inheritance model, never previously read anywhere in this
   * codebase (only the document-level catalog /Lang was). Returns undefined
   * when neither the Figure nor any ancestor declares one; callers fall
   * back to the document's own effective language in that case.
   */
  resolveInheritedLang(doc: PDFDocument, imageId: string, precomputedFigures?: PDFDict[]): string | undefined {
    const figure = this.resolveFigureForImage(doc, imageId, precomputedFigures);
    if (!figure) return undefined;
    let current: PDFDict | undefined = figure;
    let depth = 0;
    while (current && depth < 32) {
      const lang = current.get(PDFName.of('Lang'));
      if (lang instanceof PDFString) {
        const decoded = lang.decodeText();
        if (decoded) return decoded;
      }
      const parent = current.get(PDFName.of('P'));
      current = parent instanceof PDFRef && doc.context.lookup(parent) instanceof PDFDict
        ? (doc.context.lookup(parent) as PDFDict)
        : undefined;
      depth++;
    }
    return undefined;
  }

  /**
   * Set alt text on a Figure element in the PDF structure tree.
   * Matches by imageId format "img_p{page}_{index}_{name}" from imageExtractorService.
   *
   * Real incident, 2026-11-29: T3 (T3, 408pp) lost ~100 of its
   * 311 existing (publisher-authored) alt texts -- confirmed via
   * measure.py's source_alt_lost, which independently diffs the source PDF
   * against the output. Root cause: analyzeAltTextImprovement always asks
   * an AI model to "improve" whatever alt text already exists and always
   * gets SOME replacement back, auto-applied under Full Auto Mode with no
   * check for whether the existing text was already fine. `allowReplaceExisting`
   * defaults to false here as the backstop: every call site must explicitly
   * opt in, and only when it has independently confirmed (via the
   * suggestion's own issue code, not re-derived here) that this exact
   * overwrite is safe -- never "whatever this call happens to be."
   *
   * @returns ModificationResult — success: false if PDF has no structure
   * tree, or if existing alt text is non-empty/non-generic and the caller
   * didn't pass allowReplaceExisting
   */
  async setAltText(
    doc: PDFDocument,
    imageId: string,
    altText: string,
    options: { allowReplaceExisting?: boolean } = {}
  ): Promise<ModificationResult> {
    try {
      const structTreeRoot = this.getStructTreeRoot(doc);
      if (!structTreeRoot) {
        return {
          success: false,
          description: 'No structure tree',
          error: 'PDF has no tagged structure tree — alt text cannot be applied programmatically',
        };
      }

      // Struct-tree-native ids from pdf-figure-structtree.validator.ts's own
      // struct-tree walk — bypass the image/xObject-name matching below
      // entirely. That matching exists to correlate an IMAGE (found via
      // Resources/XObject) back to its Figure; these ids already name the
      // exact Figure directly (by MCID when resolvable, mirroring
      // setActualText's identical mc-vs-idx branching for
      // formula_p{page}_mc{mcid}, or by same-page positional index when the
      // validator found no MCID to bind to). CodeRabbit/Codex finding,
      // confirmed real: only the mc form was originally handled here — a
      // positional id fell through to the img_p regex below (which doesn't
      // match either), silently defaulting to page 1/index 0 and
      // potentially overwriting an unrelated Figure while reporting
      // success. Any other figure_p-prefixed id is now explicitly rejected
      // rather than falling through to the image-based path at all.
      const figureMc = imageId.match(/^figure_p(\d+)_mc(\d+)$/);
      const figureIdx = figureMc ? null : imageId.match(/^figure_p(\d+)_(\d+)$/);
      if (imageId.startsWith('figure_p') && !figureMc && !figureIdx) {
        return {
          success: false,
          description: 'Unrecognized element id',
          error: `"${imageId}" does not match the expected figure_p{page}_mc{mcid} or figure_p{page}_{index} format`,
        };
      }
      if (figureMc || figureIdx) {
        const targetPage = parseInt((figureMc ?? figureIdx!)[1], 10);
        const targetMcid = figureMc ? parseInt(figureMc[2], 10) : null;
        const figures = this.findStructureElementsByType(structTreeRoot, new Set(['Figure', 'figure']), doc.context);
        const pageRef = doc.getPage(targetPage - 1).ref;
        const figuresOnPage = figures.filter(fig => {
          const pg = this.resolveElementPageRef(fig, doc);
          if (pg) return pg.toString() === pageRef.toString();
          return this.resolvesToPageViaMcid(fig, doc, targetPage);
        });
        const target = targetMcid !== null
          ? figuresOnPage.find(f => this.structElemHasMcid(f, targetMcid))
          : figuresOnPage[parseInt(figureIdx![2], 10)];
        if (!target) {
          return {
            success: false,
            description: 'Figure element not found',
            error: `No matching Figure element for ${imageId} on page ${targetPage} — refusing to guess a different element`,
          };
        }
        const altEntry = target.get(PDFName.of('Alt'));
        const before = altEntry instanceof PDFString ? altEntry.decodeText() : (altEntry instanceof PDFHexString ? altEntry.decodeText() : 'None');
        if (before !== 'None' && !options.allowReplaceExisting && !isGenericOrPlaceholderAlt(before)) {
          return {
            success: false,
            description: 'Existing alt text preserved',
            error: `Figure (${imageId}) already has non-empty alt text ("${before}") -- declining to overwrite automatically; needs operator review`,
          };
        }
        target.set(PDFName.of('Alt'), PDFString.of(escapePdfString(altText)));
        logger.info(`[PdfModifier] Set alt text on Figure (${imageId})`);
        return {
          success: true,
          description: `Set alt text on Figure element (${imageId})`,
          pageNumber: targetPage,
          before,
          after: altText,
        };
      }

      // Parse page and index from imageId (format: img_p{page}_{index}_{...})
      const match = imageId.match(/img_p(\d+)_(\d+)/);
      const targetPage = match ? parseInt(match[1], 10) : 1;
      const targetIndex = match ? parseInt(match[2], 10) : 0;

      const figures = this.findStructureElementsByType(
        structTreeRoot,
        new Set(['Figure', 'figure']),
        doc.context
      );

      if (figures.length === 0) {
        return {
          success: false,
          description: 'No Figure elements in structure tree',
          error: 'The PDF structure tree has no Figure elements',
        };
      }

      // Try to find by page ref + index within page. A Figure with no /Pg
      // anywhere in its own subtree falls back to content-stream MCID
      // verification instead of being excluded outright -- see
      // resolvesToPageViaMcid's doc comment. Never overrides a confident
      // (if perhaps mismatched) /Pg-based resolution, only substitutes for
      // a missing one.
      const pageRef = doc.getPage(targetPage - 1).ref;
      const figuresOnPage = figures.filter(fig => {
        const pg = this.resolveElementPageRef(fig, doc);
        if (pg) return pg.toString() === pageRef.toString();
        return this.resolvesToPageViaMcid(fig, doc, targetPage);
      });

      // MCID-exact first: for a detector-tagged tree (Seam C), the image's XObject
      // is bound to a specific MCID and the Figure's /K references that MCID — so we
      // can hit the exact Figure instead of guessing by page position. Falls back to
      // an exact OBJR match (the direct-object-reference tagging form some
      // authoring tools use instead -- e.g. Adobe InDesign's /PlacedPDF
      // retagging, PR #748/#749) before falling through further to
      // positional matching below. Same two-path sequence as
      // resolveFigureForImage (:882-883) -- this was a separate, incomplete
      // copy of that same lookup, missing the OBJR fallback entirely and
      // falling straight to a positional guess for any OBJR-tagged Figure.
      //
      // The numeric slot is the occurrence ordinal (0-based) of this exact
      // invocation among every same-named XObject invocation on the page --
      // see resolveFigureForImage's own comment and mcidForXObject's doc
      // comment for why a reused XObject (invoked more than once on one
      // page) needs this to resolve the CORRECT one of its several Figures,
      // not always the first.
      const xObjectIdMatch = imageId.match(/^img_p\d+_(\d+)_(.+)$/);
      const xObjectOccurrence = xObjectIdMatch ? parseInt(xObjectIdMatch[1], 10) : 0;
      const xObjectName = xObjectIdMatch?.[2];
      const exact = xObjectName
        ? this.findFigureByImageMcid(doc, figuresOnPage, targetPage, xObjectName, xObjectOccurrence) ??
          this.findFigureByObjr(doc, figuresOnPage, targetPage, xObjectName, xObjectOccurrence)
        : null;

      // Exact MCID match, or the exact page+index match -- no cross-page
      // fallback. The fallback this replaced (figuresOnPage[0], then the
      // GLOBAL figures[targetIndex]/figures[0]) silently wrote alt text onto
      // a same-page or even entirely different-page image instead of the
      // one actually flagged, always reporting success -- the same class of
      // bug fixed in setTableSummary for the identical reason (see that
      // method's own comment). An honest failure here is strictly better.
      const target: PDFDict | undefined = exact ?? figuresOnPage[targetIndex];

      if (!target) {
        return {
          success: false,
          description: 'Figure element not found',
          error: `No Figure element at page ${targetPage}, index ${targetIndex}`,
        };
      }

      const altEntry = target.get(PDFName.of('Alt'));
      // Checks PDFHexString too, not just PDFString -- a hex-encoded existing
      // /Alt (a real, valid encoding pdf-lib's own writers use elsewhere in
      // this file, e.g. setTableSummary) previously read as 'None' here,
      // which would have made the guard below think a real existing value
      // was absent and let it through unchecked.
      const before = altEntry instanceof PDFString ? altEntry.decodeText() : (altEntry instanceof PDFHexString ? altEntry.decodeText() : 'None');
      if (before !== 'None' && !options.allowReplaceExisting && !isGenericOrPlaceholderAlt(before)) {
        return {
          success: false,
          description: 'Existing alt text preserved',
          error: `Figure (page ${targetPage}, index ${targetIndex}) already has non-empty alt text ("${before}") -- declining to overwrite automatically; needs operator review`,
        };
      }
      target.set(PDFName.of('Alt'), PDFString.of(escapePdfString(altText)));

      logger.info(`[PdfModifier] Set alt text on Figure (page ${targetPage}, index ${targetIndex})`);

      return {
        success: true,
        description: `Set alt text on Figure element (page ${targetPage}, index ${targetIndex})`,
        pageNumber: targetPage,
        before,
        after: altText,
      };
    } catch (error) {
      return {
        success: false,
        description: 'Failed to set alt text',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Writes /Alt directly onto an already-resolved struct element -- the
   * write-side counterpart used by figure-review.service.ts's
   * writeFigureAlt, for a caller that already has the EXACT target element
   * (resolved by its own struct-tree ref, via structure-tag-inventory.
   * service.ts's resolveElementRef) and so has no need for setAltText's own
   * imageId-based figure search above. Always overwrites: an explicit
   * human reviewer edit is exactly the case setAltText's own
   * allowReplaceExisting guard exists to allow, never the unreviewed
   * auto-apply path that guard protects against.
   */
  setAltTextOnElement(target: PDFDict, altText: string): void {
    target.set(PDFName.of('Alt'), PDFString.of(escapePdfString(altText)));
  }

  /**
   * MCID-exact figure match: find the MCID that marks `xObjectName`'s image on the
   * page, then the Figure whose /K references that MCID. Returns null if the tree
   * isn't MCID-bound (positional matching then applies).
   *
   * `occurrence` (0-based, default 0) picks which invocation of a
   * same-named, multiply-invoked XObject to resolve -- see mcidForXObject's
   * own doc comment for why this is needed at all (a reused image resource
   * painted at more than one position on the page is a normal, common
   * authoring pattern, not an edge case).
   */
  private findFigureByImageMcid(
    doc: PDFDocument,
    figuresOnPage: PDFDict[],
    targetPage: number,
    xObjectName: string,
    occurrence = 0,
  ): PDFDict | null {
    const mcid = this.mcidForXObject(doc, targetPage, xObjectName, occurrence);
    if (mcid === null) return null;
    return figuresOnPage.find((fig) => this.structElemHasMcid(fig, mcid)) ?? null;
  }

  /**
   * Find a Figure whose /K contains an /OBJR pointing directly at the named
   * XObject on the target page -- the direct-object-reference tagging form,
   * checked as a fallback alongside (never instead of) findFigureByImageMcid
   * above. A Figure is tagged one way or the other, not both, so trying this
   * only after an MCID match misses is safe and exact -- no ambiguity, no
   * guessing, same discipline as the MCID path.
   *
   * `occurrence` (0-based, default 0): an OBJR points at the XObject's own
   * indirect reference, which is IDENTICAL for every invocation of a reused
   * resource -- it cannot itself distinguish which on-page placement a given
   * OBJR-tagged Figure belongs to. When more than one Figure on the page
   * carries an OBJR to the SAME xObjectRef (each a separate, legitimately
   * OBJR-tagged invocation), `occurrence` selects the Nth such Figure
   * (struct-tree traversal order) instead of always the first -- the same
   * disambiguation findFigureByImageMcid applies via mcidForXObject, kept
   * consistent here for symmetry even though this path has no content-stream
   * position of its own to anchor the ordinal to.
   */
  private findFigureByObjr(
    doc: PDFDocument,
    figuresOnPage: PDFDict[],
    targetPage: number,
    xObjectName: string,
    occurrence = 0,
  ): PDFDict | null {
    const xObjectRef = this.resolveXObjectRef(doc, targetPage, xObjectName);
    if (!xObjectRef) return null;
    const matches = figuresOnPage.filter((fig) => this.structElemHasObjrTo(fig, doc, xObjectRef));
    return matches[occurrence] ?? null;
  }

  /** The PDFRef of a named XObject in a page's /Resources /XObject dict, if any (undefined/direct entries return null -- an XObject resource is always stored indirectly in practice, and an OBJR's /Obj is always a PDFRef, so only an indirect entry can ever match). */
  private resolveXObjectRef(doc: PDFDocument, targetPage: number, xObjectName: string): PDFRef | null {
    let page;
    try {
      page = doc.getPage(targetPage - 1);
    } catch {
      return null;
    }
    const resourcesRaw = page.node.get(PDFName.of('Resources'));
    const resources = resourcesRaw instanceof PDFRef ? doc.context.lookup(resourcesRaw) : resourcesRaw;
    if (!(resources instanceof PDFDict)) return null;
    const xObjectsRaw = resources.get(PDFName.of('XObject'));
    const xObjects = xObjectsRaw instanceof PDFRef ? doc.context.lookup(xObjectsRaw) : xObjectsRaw;
    if (!(xObjects instanceof PDFDict)) return null;
    const entry = xObjects.get(PDFName.of(xObjectName));
    return entry instanceof PDFRef ? entry : null;
  }

  /** True if a StructElem's /K contains (directly, or nested in arrays) an /OBJR whose /Obj is exactly xObjectRef. */
  private structElemHasObjrTo(elem: PDFDict, doc: PDFDocument, xObjectRef: PDFRef): boolean {
    return this.kContainsObjrTo(elem.get(PDFName.of('K')), doc, xObjectRef);
  }

  private kContainsObjrTo(k: unknown, doc: PDFDocument, xObjectRef: PDFRef): boolean {
    const resolved = k instanceof PDFRef ? doc.context.lookup(k) : k;
    if (resolved instanceof PDFDict) {
      const type = resolved.get(PDFName.of('Type'));
      if (type instanceof PDFName && type.asString().replace(/^\//, '') === 'OBJR') {
        const obj = resolved.get(PDFName.of('Obj'));
        return obj instanceof PDFRef && obj.toString() === xObjectRef.toString();
      }
      return false;
    }
    if (resolved instanceof PDFArray) {
      for (let i = 0; i < resolved.size(); i++) {
        if (this.kContainsObjrTo(resolved.get(i), doc, xObjectRef)) return true;
      }
    }
    return false;
  }

  /**
   * MCID of the marked-content sequence enclosing the (occurrence)-th
   * `/xObjectName Do` on the page (0-based, default 0 -- the first
   * invocation, matching this method's original, single-invocation-only
   * behavior for every pre-existing caller that doesn't pass it).
   *
   * `occurrence` exists because a reused XObject resource (the same
   * embedded image invoked more than once on one page, at different
   * positions -- a normal, common authoring pattern, not an edge case) was
   * previously ALWAYS resolved to its FIRST invocation's MCID regardless of
   * which specific placement a caller actually meant: this method returned
   * as soon as it found ANY `/xObjectName Do`, with no way to target the
   * second, third, etc. invocation's own, DIFFERENT enclosing Figure.
   * Confirmed real-world symptom of this exact conflation: a client manual
   * QC report flagged "Duplicate figure tags and alt text" on a live job
   * (T1.pdf) -- two genuinely different
   * invocations of one reused image resource, each with its own real
   * Figure/MCID, could never be told apart here. image-extractor.service.ts's
   * ImageInfo.index now carries this exact occurrence number end-to-end
   * (see its own doc comment) so callers resolving a SPECIFIC invocation
   * (findFigureByImageMcid, and transitively resolveFigureForImage/
   * setAltText) can request it directly instead of silently colliding on
   * the first one every time.
   */
  private mcidForXObject(doc: PDFDocument, targetPage: number, xObjectName: string, occurrence = 0): number | null {
    const content = this.decodePageContent(doc, targetPage);
    if (!content) return null;
    // BDC's property dict (with or without /MCID among other keys, e.g.
    // << /Lang (en-US) /MCID 7 >>) | BMC | EMC | `/name Do` — walk in
    // source order tracking the MCID stack.
    const re = /<<((?:(?!>>).)*)>>\s*BDC|\/[\w.#+-]+\s+BMC|\bEMC\b|\/([\w.#+-]+)\s+Do\b/g;
    const stack: number[] = [];
    let seen = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (m[1] !== undefined) {                               // BDC (dict may or may not carry /MCID)
        const mcidMatch = /\/MCID\s+(\d+)/.exec(m[1]);
        stack.push(mcidMatch ? Number(mcidMatch[1]) : -1);
      } else if (m[2] !== undefined) {                        // `/name Do`
        if (m[2] === xObjectName) {
          if (seen === occurrence) {
            for (let i = stack.length - 1; i >= 0; i--) if (stack[i] >= 0) return stack[i];
            return null;
          }
          seen++;
        }
      } else if (/BMC$/.test(m[0])) stack.push(-1);           // artifact BMC (no MCID)
      else stack.pop();                                       // EMC
    }
    return null;
  }

  /** Decode a page's content stream(s) to a single string (latin1). */
  private decodePageContent(doc: PDFDocument, targetPage: number): string | null {
    return decodePageContentShared(doc, targetPage);
  }

  /** True if a StructElem's /K references the given MCID (bare number, array, or MCR dict). */
  private structElemHasMcid(elem: PDFDict, mcid: number): boolean {
    const k = elem.get(PDFName.of('K'));
    if (k instanceof PDFNumber) return k.asNumber() === mcid;
    if (k instanceof PDFArray) {
      for (let i = 0; i < k.size(); i++) {
        const item = k.get(i);
        if (item instanceof PDFNumber && item.asNumber() === mcid) return true;
        if (item instanceof PDFDict) {
          const m = item.get(PDFName.of('MCID'));
          if (m instanceof PDFNumber && m.asNumber() === mcid) return true;
        }
      }
    }
    return false;
  }

  /**
   * Set /ActualText on a structure element in the PDF — e.g. a LaTeX or
   * plain-text rendering of a math expression, which screen readers announce.
   * Matches by elementId "formula_p{page}_mc{mcid}" (MCID-exact) or
   * "formula_p{page}_{index}" (positional, for elements with no MCID).
   *
   * `elementTypes` defaults to Formula elements but can be widened — e.g. a
   * table region heuristically redirected to a formula suggestion is still
   * tagged /Table in the structure tree, so applying its suggestion means
   * searching Table elements instead. See TABLE_LIKELY_FORMULA_CODE.
   *
   * Deliberately does not fall back across pages or to a different index
   * when the requested match isn't found — an unresolved id fails the
   * modification rather than silently writing ActualText onto the wrong
   * element.
   */
  async setActualText(
    doc: PDFDocument,
    elementId: string,
    actualText: string,
    elementTypes: Set<string> = new Set(['Formula', 'formula']),
  ): Promise<ModificationResult> {
    try {
      const structTreeRoot = this.getStructTreeRoot(doc);
      if (!structTreeRoot) {
        return { success: false, description: 'No structure tree', error: 'PDF has no tagged structure tree — ActualText cannot be applied programmatically' };
      }
      const mc = elementId.match(/formula_p(\d+)_mc(\d+)/);
      const idx = mc ? null : elementId.match(/formula_p(\d+)_(\d+)/);
      if (!mc && !idx) {
        return { success: false, description: 'Unrecognized element id', error: `"${elementId}" does not match the expected formula_p{page}_mc{mcid} or formula_p{page}_{index} format` };
      }
      const targetPage = mc ? parseInt(mc[1], 10) : parseInt(idx![1], 10);

      const typeLabel = [...elementTypes].join('/');
      const elements = this.findStructureElementsByType(structTreeRoot, elementTypes, doc.context);
      if (elements.length === 0) {
        return { success: false, description: `No ${typeLabel} elements in structure tree`, error: `The PDF structure tree has no ${typeLabel} elements` };
      }
      const pageRef = doc.getPage(targetPage - 1).ref;
      const elementsOnPage = elements.filter((f) => {
        const pg = this.resolveElementPageRef(f, doc);
        if (pg) return pg.toString() === pageRef.toString();
        return this.resolvesToPageViaMcid(f, doc, targetPage);
      });

      const target = mc
        ? elementsOnPage.find((f) => this.structElemHasMcid(f, Number(mc[2])))
        : elementsOnPage[parseInt(idx![2], 10)];
      if (!target) {
        return {
          success: false,
          description: 'Target element not found',
          error: `No matching ${typeLabel} element for ${elementId} on page ${targetPage} — refusing to guess a different element`,
        };
      }
      const prev = target.get(PDFName.of('ActualText'));
      const before = prev instanceof PDFString ? prev.decodeText() : 'None';
      target.set(PDFName.of('ActualText'), PDFString.of(escapePdfString(actualText)));
      logger.info(`[PdfModifier] Set ActualText (${elementId})`);
      return { success: true, description: `Set ActualText on element (${elementId})`, pageNumber: targetPage, before, after: actualText };
    } catch (error) {
      return { success: false, description: 'Failed to set ActualText', error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Set a summary attribute on a Table element in the PDF structure tree.
   * Matches by tableId format "table_p{page}_{index}" from structureAnalyzerService.
   *
   * @returns ModificationResult — success: false if PDF has no structure tree
   */
  async setTableSummary(
    doc: PDFDocument,
    tableId: string,
    summary: string
  ): Promise<ModificationResult> {
    try {
      const structTreeRoot = this.getStructTreeRoot(doc);
      if (!structTreeRoot) {
        return {
          success: false,
          description: 'No structure tree',
          error: 'PDF has no tagged structure tree — table summary cannot be applied programmatically',
        };
      }

      // Parse page and index from tableId (format: table_p{page}_{index})
      const match = tableId.match(/table_p(\d+)_(\d+)/);
      const targetPage = match ? parseInt(match[1], 10) : 1;
      const targetIndex = match ? parseInt(match[2], 10) : 0;

      const tables = this.findStructureElementsByType(
        structTreeRoot,
        new Set(['Table', 'table']),
        doc.context
      );

      if (tables.length === 0) {
        return {
          success: false,
          description: 'No Table elements in structure tree',
          error: 'The PDF structure tree has no Table elements',
        };
      }

      const pageRef = doc.getPage(targetPage - 1).ref;
      const tablesOnPage = tables.filter(t => {
        const pg = this.resolveElementPageRef(t, doc);
        // resolveElementPageRef found /Pg (own or subtree) but it doesn't
        // match -- a confident, structure-tree-sourced answer that this
        // table isn't the one. Trust it; don't second-guess with MCID.
        if (pg) return pg.toString() === pageRef.toString();
        // No /Pg anywhere in this element's subtree at all -- fall back to
        // content-stream MCID verification instead of excluding it outright.
        return this.resolvesToPageViaMcid(t, doc, targetPage);
      });

      // Exact page+index match only -- no cross-page fallback. The fallback
      // this replaced (tablesOnPage[0], then the GLOBAL tables[targetIndex]/
      // tables[0]) "solved" an empty tablesOnPage by writing the summary onto
      // a same-page or even entirely different-page table instead -- always
      // reporting success, so the flagged table's real issue just re-fired
      // every remediation round forever, while an unrelated table's summary
      // got silently overwritten. An honest failure here (matching
      // pdf-structure-writer.service.ts's findTargetTable, which never had
      // this fallback) is strictly better: the caller already handles and
      // logs a failed apply correctly, whereas a false "success" is
      // indistinguishable from a real fix without manually re-inspecting output.
      const target: PDFDict | undefined = tablesOnPage[targetIndex];

      if (!target) {
        return {
          success: false,
          description: 'Table element not found',
          error: `No Table element at page ${targetPage}, index ${targetIndex}`,
        };
      }

      // Summary is a /Table-owner ATTRIBUTE (/A << /O /Table /Summary ... >>),
      // which is what Acrobat's "Table summary" rule reads -- this used to be
      // written as a direct element key, which no checker reads, so Acrobat
      // kept failing tables Ninja reported as fixed (T1, QC Theme E). Any
      // legacy direct key is migrated into the attribute and removed.
      const before = setTableSummaryAttribute(doc, target, summary) ?? 'None';

      logger.info(`[PdfModifier] Set summary on Table (page ${targetPage}, index ${targetIndex})`);

      return {
        success: true,
        description: `Set summary on Table element (page ${targetPage}, index ${targetIndex})`,
        pageNumber: targetPage,
        before,
        after: summary,
      };
    } catch (error) {
      return {
        success: false,
        description: 'Failed to set table summary',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Set an accessible description on the Link annotation whose /Rect is
   * closest to the flagged link's position. Unlike setAltText/setTableSummary,
   * there's no stable element ID to key off of here -- pdf-link.validator.ts
   * never records a ref or MCID for a flagged link, only a page number and
   * bounding box -- so matching is purely positional, with no MCID fallback
   * to disambiguate overlapping/adjacent links on a busy page. Bounded by
   * MAX_LINK_MATCH_DISTANCE_PT (rejects a match that isn't actually close --
   * better to fail than write to an unrelated link) and a runner-up margin
   * (rejects when a second candidate is nearly as close, rather than
   * silently guessing between two plausible links). Sets /Contents on the
   * Link annotation itself (ISO 32000-1 14.9.3) rather than a structure
   * element's /Alt: this works whether or not the link is tagged, and is
   * the mechanism veraPDF's own Matterhorn 28 checks for. /Contents is
   * PDFHexString-encoded (not PDFString) so non-Latin/backslash/paren
   * characters round-trip correctly -- matches renameBookmark's Title
   * encoding below.
   *
   * @returns ModificationResult — success: false if the issue has no
   *   boundingBox/pageNumber, the page has no /Annots, no Link annotation is
   *   found on it, the closest one is too far away, or the match is ambiguous
   */
  async setLinkAltText(
    doc: PDFDocument,
    issue: AuditIssue,
    altText: string
  ): Promise<ModificationResult> {
    const MAX_LINK_MATCH_DISTANCE_PT = 20;
    const LINK_AMBIGUITY_MARGIN_PT = 10;
    try {
      const targetPage = issue.pageNumber;
      const bbox = issue.boundingBox;
      if (!targetPage) {
        return {
          success: false,
          description: 'Link position not available',
          error: 'Issue has no pageNumber to locate the link',
        };
      }

      // AuditIssue.linkMissingContentsRef (see its own doc comment): a
      // direct /Annots-index handle to the EXACT annotation
      // pdf-link-completeness.validator.ts found at detection time, for
      // MATTERHORN-28-004 issues from that validator. Tried first, ahead
      // of both the bbox-less and bbox positional-match branches below --
      // no proximity guess needed, so a dense page where rows sit inside
      // the ambiguity margin below no longer blocks the fix. Falls through
      // to positional matching (not an error) if the index no longer
      // resolves, e.g. the page's /Annots array changed since detection.
      if (issue.linkMissingContentsRef) {
        const direct = this.resolveLinkAnnotationByIndex(doc, targetPage, issue.linkMissingContentsRef.annotIndex);
        if (direct) {
          const contentsEntry = direct.get(PDFName.of('Contents'));
          const before =
            contentsEntry instanceof PDFString || contentsEntry instanceof PDFHexString
              ? contentsEntry.decodeText()
              : 'None';
          if (before !== 'None' && before.trim().length > 0) {
            return {
              success: false,
              description: 'Existing link description preserved',
              error: `Link annotation on page ${targetPage} already has an accessible description ("${before}") -- declining to overwrite automatically; needs operator review`,
            };
          }
          direct.set(PDFName.of('Contents'), PDFHexString.fromText(altText));
          this.trySetLinkStructAlt(doc, direct, altText);
          logger.info(`[PdfModifier] Set link description on page ${targetPage} (direct annotation reference, no positional match needed)`);
          return {
            success: true,
            description: `Set accessible description on link (page ${targetPage})`,
            pageNumber: targetPage,
            before: 'None',
            after: altText,
          };
        }
        logger.info(`[PdfModifier] linkMissingContentsRef.annotIndex=${issue.linkMissingContentsRef.annotIndex} no longer resolves on page ${targetPage} -- falling back to positional matching`);
      }

      // pdfa11y-sourced issues (e.g. MATTERHORN-28-004) carry no
      // boundingBox at all -- their own context is a struct_path string,
      // not positional data. Fall back to the same single-candidate
      // resolution analyzeLinkText (ai-analysis.service.ts) already used to
      // draft a description for this link in the first place
      // (findLinksMissingContents, below) -- kept as the one shared
      // resolution so analysis and apply can never target different links.
      if (!bbox) {
        const candidates = this.findLinksMissingContents(doc, targetPage);
        if (candidates.length !== 1) {
          return {
            success: false,
            description: candidates.length === 0 ? 'No undescribed Link annotation found' : 'Multiple undescribed Link annotations found',
            error: `Expected exactly 1 Link annotation missing /Contents on page ${targetPage} (no position data to disambiguate), found ${candidates.length} -- refusing to guess`,
          };
        }
        const best = candidates[0].annot;
        best.set(PDFName.of('Contents'), PDFHexString.fromText(altText));
        this.trySetLinkStructAlt(doc, best, altText);
        logger.info(`[PdfModifier] Set link description on page ${targetPage} (sole undescribed-link match, no position data)`);
        return {
          success: true,
          description: `Set accessible description on link (page ${targetPage})`,
          pageNumber: targetPage,
          before: 'None',
          after: altText,
        };
      }

      const page = doc.getPage(targetPage - 1);
      const annotsRaw = page.node.get(PDFName.of('Annots'));
      const annots = annotsRaw instanceof PDFArray ? annotsRaw : annotsRaw ? doc.context.lookup(annotsRaw) : null;
      if (!(annots instanceof PDFArray)) {
        return {
          success: false,
          description: 'No annotations on page',
          error: `Page ${targetPage} has no /Annots`,
        };
      }

      // boundingBox is top-left-origin (see AuditIssue's own doc comment);
      // PDF /Rect is bottom-left-origin -- same y-flip idiom used for
      // content-stream position matching in pdf-contrast-writer.service.ts.
      const targetCenterX = bbox.x + bbox.width / 2;
      const targetCenterY = bbox.pageHeight - (bbox.y + bbox.height / 2);

      let best: PDFDict | null = null;
      let bestDist = Infinity;
      let secondBestDist = Infinity;
      for (let i = 0; i < annots.size(); i++) {
        const annotRef = annots.get(i);
        const annot = annotRef instanceof PDFRef ? doc.context.lookup(annotRef) : annotRef;
        if (!(annot instanceof PDFDict)) continue;
        if (annot.get(PDFName.of('Subtype'))?.toString() !== '/Link') continue;

        const rect = annot.get(PDFName.of('Rect'));
        if (!(rect instanceof PDFArray) || rect.size() !== 4) continue;
        const coords = [0, 1, 2, 3].map((idx) => {
          const n = rect.get(idx);
          return n instanceof PDFNumber ? n.asNumber() : 0;
        });
        const [llx, lly, urx, ury] = coords;
        const dist = Math.hypot((llx + urx) / 2 - targetCenterX, (lly + ury) / 2 - targetCenterY);
        if (dist < bestDist) {
          secondBestDist = bestDist;
          bestDist = dist;
          best = annot;
        } else if (dist < secondBestDist) {
          secondBestDist = dist;
        }
      }

      if (!best) {
        return {
          success: false,
          description: 'No Link annotation found',
          error: `No Link annotation on page ${targetPage}`,
        };
      }
      if (bestDist > MAX_LINK_MATCH_DISTANCE_PT) {
        return {
          success: false,
          description: 'No Link annotation close enough to the flagged position',
          error: `Closest Link annotation on page ${targetPage} is ${bestDist.toFixed(1)}pt away (max ${MAX_LINK_MATCH_DISTANCE_PT}pt) -- refusing to guess`,
        };
      }
      if (secondBestDist - bestDist < LINK_AMBIGUITY_MARGIN_PT) {
        return {
          success: false,
          description: 'Ambiguous link match',
          error: `Multiple Link annotations near the flagged position on page ${targetPage} (closest ${bestDist.toFixed(1)}pt, runner-up ${secondBestDist.toFixed(1)}pt) -- refusing to guess`,
        };
      }

      const contentsEntry = best.get(PDFName.of('Contents'));
      const before =
        contentsEntry instanceof PDFString || contentsEntry instanceof PDFHexString
          ? contentsEntry.decodeText()
          : 'None';
      // Unlike the bbox-less fallback above (which only ever matches a Link
      // already confirmed to have no /Contents at all, via
      // findLinksMissingContents), this positional-match branch is also the
      // apply path for LINK-NOT-DESCRIPTIVE/LINK-URL-AS-TEXT/LINK-GENERIC-TEXT
      // (ai-analysis.service.ts's LINK_CODES) -- "quality" issues about the
      // link's *visible* text that carry a real bounding box and can land on
      // a Link whose /Contents accessible description already exists and is
      // real. Same never-replace rule as setAltText: decline rather than
      // silently overwrite.
      if (before !== 'None' && before.trim().length > 0) {
        return {
          success: false,
          description: 'Existing link description preserved',
          error: `Link annotation on page ${targetPage} already has an accessible description ("${before}") -- declining to overwrite automatically; needs operator review`,
        };
      }
      best.set(PDFName.of('Contents'), PDFHexString.fromText(altText));
      this.trySetLinkStructAlt(doc, best, altText);

      logger.info(`[PdfModifier] Set link description on page ${targetPage} (positional match, ${bestDist.toFixed(1)}pt from target)`);

      return {
        success: true,
        description: `Set accessible description on link (page ${targetPage})`,
        pageNumber: targetPage,
        before,
        after: altText,
      };
    } catch (error) {
      return {
        success: false,
        description: 'Failed to set link description',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Best-effort: also sets a Link annotation's enclosing structure
   * element's own /Alt to the same accessible description, alongside
   * /Contents on the annotation itself (set by setLinkAltText's two call
   * sites above) -- never the visible page text, which both call sites
   * already leave untouched. PDF/UA readers can source a Link's
   * accessible name from either /Contents or the struct element's /Alt;
   * setting both is strictly additive. Silently no-ops when the
   * annotation has no /StructParent, the key doesn't resolve to a real
   * struct element (/Contents alone already satisfies MATTERHORN-28-004),
   * or the struct element already carries its own non-empty /Alt -- same
   * never-replace rule as setAltText, checked here (not in each caller) so
   * both of setLinkAltText's call sites get it uniformly: a Link can lack
   * /Contents yet still have a real, independently-authored struct /Alt.
   */
  private trySetLinkStructAlt(doc: PDFDocument, linkAnnot: PDFDict, altText: string): void {
    const structParentRaw = linkAnnot.get(PDFName.of('StructParent'));
    const structParent = structParentRaw instanceof PDFRef ? doc.context.lookup(structParentRaw) : structParentRaw;
    if (!(structParent instanceof PDFNumber)) return;
    const structElem = this.resolveStructElementByAnnotationStructParent(doc, structParent.asNumber());
    if (!structElem) return;
    const existingAlt = structElem.get(PDFName.of('Alt'));
    const existingAltText =
      existingAlt instanceof PDFString || existingAlt instanceof PDFHexString ? existingAlt.decodeText().trim() : '';
    if (existingAltText.length > 0) return;
    structElem.set(PDFName.of('Alt'), PDFHexString.fromText(altText));
  }

  /**
   * Resolves a standalone object's /StructParent key back to its structure
   * element, via /StructTreeRoot's own top-level /ParentTree -- a separate,
   * document-wide keyspace from a page's own MCID-indexed ParentTree array
   * (pdf-structure-writer.service.ts's appendAnnotationParentTreeEntry is
   * the only place in this codebase that assigns one of these keys; see its
   * own doc comment for the two-mechanisms distinction). Walks the whole
   * /Kids hierarchy rather than assuming a flat tree, same shape as
   * pdf-structure-writer.service.ts's own page-indexed ParentTree walk.
   */
  private resolveStructElementByAnnotationStructParent(doc: PDFDocument, key: number): PDFDict | null {
    const structTreeRoot = this.getStructTreeRoot(doc);
    if (!structTreeRoot) return null;
    const parentTreeRaw = structTreeRoot.get(PDFName.of('ParentTree'));
    const parentTreeDict = parentTreeRaw instanceof PDFRef ? doc.context.lookup(parentTreeRaw) : parentTreeRaw;
    if (!(parentTreeDict instanceof PDFDict)) return null;

    const findInNode = (node: PDFDict): PDFDict | null => {
      const numsRaw = node.get(PDFName.of('Nums'));
      if (numsRaw) {
        const numsArr = numsRaw instanceof PDFRef ? doc.context.lookup(numsRaw) : numsRaw;
        if (!(numsArr instanceof PDFArray)) return null;
        const raw = numsArr.asArray();
        for (let i = 0; i < raw.length; i += 2) {
          const keyEntry = raw[i] instanceof PDFRef ? doc.context.lookup(raw[i] as PDFRef) : raw[i];
          const foundKey = keyEntry instanceof PDFNumber ? keyEntry.asNumber() : null;
          if (foundKey !== key) continue;
          const valRaw = raw[i + 1];
          const val = valRaw instanceof PDFRef ? doc.context.lookup(valRaw) : valRaw;
          return val instanceof PDFDict ? val : null;
        }
        return null;
      }
      const kidsRaw = node.get(PDFName.of('Kids'));
      if (!kidsRaw) return null;
      const kids = kidsRaw instanceof PDFRef ? doc.context.lookup(kidsRaw) : kidsRaw;
      if (!(kids instanceof PDFArray)) return null;
      for (const kidRef of kids.asArray()) {
        const kid = kidRef instanceof PDFRef ? doc.context.lookup(kidRef) : kidRef;
        if (!(kid instanceof PDFDict)) continue;
        const limitsRaw = kid.get(PDFName.of('Limits'));
        const limits = limitsRaw instanceof PDFRef ? doc.context.lookup(limitsRaw) : limitsRaw;
        if (limits instanceof PDFArray) {
          const bounds = limits.asArray();
          const lo = bounds[0] instanceof PDFNumber ? (bounds[0] as PDFNumber).asNumber() : null;
          const hi = bounds[1] instanceof PDFNumber ? (bounds[1] as PDFNumber).asNumber() : null;
          if (lo !== null && hi !== null && (key < lo || key > hi)) continue;
        }
        const found = findInNode(kid);
        if (found) return found;
      }
      return null;
    };
    return findInNode(parentTreeDict);
  }

  /**
   * Finds every Link annotation on a page whose own /Contents entry is
   * absent -- the MATTERHORN-28-004 condition (an annotation with neither a
   * /Contents entry nor an /Alt on its enclosing structure element).
   * Deliberately does NOT also check each candidate's enclosing structure
   * element for an /Alt that might independently satisfy the condition:
   * writing /Contents on a link that already has one via its enclosing
   * /Alt is redundant, never wrong, so skipping that (more expensive)
   * struct-tree walk only ever widens recall, it can't misfire.
   *
   * Shared by analyzeLinkText (ai-analysis.service.ts, to find a
   * description target) and setLinkAltText's own bbox-less fallback above
   * (to actually apply it) -- kept as the single resolution so analysis
   * and apply can never disagree about which link is being described.
   * Treats a present-but-empty/whitespace-only /Contents the same as a
   * fully absent one -- matching measure.py's own `links_without_contents`
   * definition (scripts/qc-regression/measure.py), the acceptance metric
   * this helper's own detection side (pdf-link-completeness.validator.ts's
   * MATTERHORN-28-004 check) is measured against.
   */
  findLinksMissingContents(
    doc: PDFDocument,
    pageNumber: number
  ): { annot: PDFDict; annotIndex: number; objNum?: number; gen?: number }[] {
    const results: { annot: PDFDict; annotIndex: number; objNum?: number; gen?: number }[] = [];
    let page;
    try {
      page = doc.getPage(pageNumber - 1);
    } catch {
      return results;
    }
    const annotsRaw = page.node.get(PDFName.of('Annots'));
    const annots = annotsRaw instanceof PDFArray ? annotsRaw : annotsRaw ? doc.context.lookup(annotsRaw) : null;
    if (!(annots instanceof PDFArray)) return results;

    for (let i = 0; i < annots.size(); i++) {
      const annotRef = annots.get(i);
      const annot = annotRef instanceof PDFRef ? doc.context.lookup(annotRef) : annotRef;
      if (!(annot instanceof PDFDict)) continue;
      if (annot.get(PDFName.of('Subtype'))?.toString() !== '/Link') continue;
      const contents = annot.get(PDFName.of('Contents'));
      const contentsText =
        contents instanceof PDFString || contents instanceof PDFHexString ? contents.decodeText().trim() : '';
      if (contentsText.length > 0) continue;
      results.push({
        annot,
        annotIndex: i,
        objNum: annotRef instanceof PDFRef ? annotRef.objectNumber : undefined,
        gen: annotRef instanceof PDFRef ? annotRef.generationNumber : undefined,
      });
    }
    return results;
  }

  /**
   * Resolves a Link annotation directly by its own /Annots array index --
   * the counterpart to findLinksMissingContents' positional candidate
   * search above, for the AuditIssue.linkMissingContentsRef fast path
   * (see that field's own doc comment). Returns null (never guesses) when
   * the index is out of range, no longer resolves to a dict, or the
   * annotation at that index isn't a /Link anymore -- same "decline rather
   * than guess" convention as every positional match in this file; callers
   * fall back to their own positional matching in that case.
   */
  resolveLinkAnnotationByIndex(doc: PDFDocument, pageNumber: number, annotIndex: number): PDFDict | null {
    let page;
    try {
      page = doc.getPage(pageNumber - 1);
    } catch {
      return null;
    }
    const annotsRaw = page.node.get(PDFName.of('Annots'));
    const annots = annotsRaw instanceof PDFArray ? annotsRaw : annotsRaw ? doc.context.lookup(annotsRaw) : null;
    if (!(annots instanceof PDFArray)) return null;
    if (annotIndex < 0 || annotIndex >= annots.size()) return null;

    const annotRef = annots.get(annotIndex);
    const annot = annotRef instanceof PDFRef ? doc.context.lookup(annotRef) : annotRef;
    if (!(annot instanceof PDFDict)) return null;
    if (annot.get(PDFName.of('Subtype'))?.toString() !== '/Link') return null;
    return annot;
  }

  /**
   * Positionally matches ONE undescribed Link annotation on a page against
   * a boundingBox -- same closest-match-with-ambiguity-margin algorithm as
   * setLinkAltText's own bbox branch below, but scoped to
   * findLinksMissingContents' own candidate set rather than every /Link on
   * the page (this file's established per-feature-duplication convention
   * over a shared refactor of already-stable code -- see
   * header-footer-varying-content.ts's own doc comment for the same
   * precedent). Lets analyzeLinkMissingContents (ai-analysis.service.ts)
   * resolve WHICH of several undescribed links on one page a given issue
   * refers to, using the SAME boundingBox pdf-link-completeness.validator.ts
   * already attaches (from the annotation's own /Rect) -- rather than
   * refusing outright whenever a page has more than one undescribed link,
   * which real multi-link pages do constantly. Returns null (no close-
   * enough or unambiguous match) rather than guess, same as every other
   * positional match in this file.
   */
  matchUndescribedLinkByPosition(
    doc: PDFDocument,
    pageNumber: number,
    bbox: { x: number; y: number; width: number; height: number; pageHeight: number }
  ): PDFDict | null {
    const MAX_LINK_MATCH_DISTANCE_PT = 20;
    const LINK_AMBIGUITY_MARGIN_PT = 10;
    const candidates = this.findLinksMissingContents(doc, pageNumber);
    if (candidates.length === 0) return null;

    const targetCenterX = bbox.x + bbox.width / 2;
    const targetCenterY = bbox.pageHeight - (bbox.y + bbox.height / 2);

    let best: PDFDict | null = null;
    let bestDist = Infinity;
    let secondBestDist = Infinity;
    for (const { annot } of candidates) {
      const rect = annot.get(PDFName.of('Rect'));
      if (!(rect instanceof PDFArray) || rect.size() !== 4) continue;
      const coords = [0, 1, 2, 3].map((idx) => {
        const n = rect.get(idx);
        return n instanceof PDFNumber ? n.asNumber() : 0;
      });
      const [llx, lly, urx, ury] = coords;
      const dist = Math.hypot((llx + urx) / 2 - targetCenterX, (lly + ury) / 2 - targetCenterY);
      if (dist < bestDist) {
        secondBestDist = bestDist;
        bestDist = dist;
        best = annot;
      } else if (dist < secondBestDist) {
        secondBestDist = dist;
      }
    }

    if (!best || bestDist > MAX_LINK_MATCH_DISTANCE_PT) return null;
    if (secondBestDist - bestDist < LINK_AMBIGUITY_MARGIN_PT) return null;
    return best;
  }

  /** Extracts a Link annotation's own /A /URI action target, if it has one. */
  getLinkUri(doc: PDFDocument, annot: PDFDict): string | null {
    const actionRaw = annot.get(PDFName.of('A'));
    const action = actionRaw instanceof PDFDict ? actionRaw : actionRaw ? doc.context.lookup(actionRaw) : null;
    if (!(action instanceof PDFDict)) return null;
    const uri = action.get(PDFName.of('URI'));
    return uri instanceof PDFString || uri instanceof PDFHexString ? uri.decodeText() : null;
  }

  /**
   * Resolves a Link annotation's own internal GoTo destination -- its own
   * /A action when /S is /GoTo, falling back to a legacy direct /Dest --
   * to a 1-indexed page number. Named destinations (a PDFName or string,
   * resolved through the catalog's /Dests dict and /Names /Dests name
   * tree) are followed up to a small depth guard against a malformed
   * cyclic map. Returns null for anything else (an external GoToR/Launch
   * action, an unresolvable name, a destination array with no page
   * reference) -- declines rather than guesses, matching this file's own
   * established discipline for every other positional/structural match.
   */
  getLinkDestinationPageNumber(doc: PDFDocument, annot: PDFDict): number | null {
    const actionRaw = annot.get(PDFName.of('A'));
    const action = actionRaw instanceof PDFRef ? doc.context.lookup(actionRaw) : actionRaw;
    let dest: unknown;
    if (action instanceof PDFDict) {
      if (action.get(PDFName.of('S'))?.toString() !== '/GoTo') return null; // a real action exists but isn't /GoTo
      dest = action.get(PDFName.of('D'));
    } else {
      dest = annot.get(PDFName.of('Dest'));
    }

    const pageIndexByRef = new Map<string, number>();
    doc.getPages().forEach((p, i) => pageIndexByRef.set(p.ref.toString(), i + 1));
    return this.resolveDestToPageNumber(doc, dest, pageIndexByRef, this.getNamedDestinations(doc), 0);
  }

  /** Named destinations from the catalog's own /Dests dict and /Names /Dests name tree, keyed by each source's own natural string form (see resolveDestToPageNumber's own lookup-side matching). */
  private getNamedDestinations(doc: PDFDocument): Map<string, unknown> {
    const out = new Map<string, unknown>();
    const catalog = doc.context.lookup(doc.context.trailerInfo.Root);
    if (!(catalog instanceof PDFDict)) return out;

    const destsRaw = catalog.get(PDFName.of('Dests'));
    const destsDict = destsRaw instanceof PDFRef ? doc.context.lookup(destsRaw) : destsRaw;
    if (destsDict instanceof PDFDict) {
      for (const [k, v] of destsDict.entries()) out.set(k.toString(), v);
    }

    const namesRaw = catalog.get(PDFName.of('Names'));
    const names = namesRaw instanceof PDFRef ? doc.context.lookup(namesRaw) : namesRaw;
    const treeRaw = names instanceof PDFDict ? names.get(PDFName.of('Dests')) : undefined;
    const tree = treeRaw instanceof PDFRef ? doc.context.lookup(treeRaw) : treeRaw;
    const stack: unknown[] = tree ? [tree] : [];
    let guard = 0;
    while (stack.length > 0 && guard++ < 10000) {
      const nodeRaw = stack.pop();
      const node = nodeRaw instanceof PDFRef ? doc.context.lookup(nodeRaw) : nodeRaw;
      if (!(node instanceof PDFDict)) continue;
      const pairsRaw = node.get(PDFName.of('Names'));
      const pairs = pairsRaw instanceof PDFRef ? doc.context.lookup(pairsRaw) : pairsRaw;
      if (pairs instanceof PDFArray) {
        for (let i = 0; i + 1 < pairs.size(); i += 2) {
          const keyRaw = pairs.get(i);
          const key = keyRaw instanceof PDFString || keyRaw instanceof PDFHexString ? keyRaw.decodeText() : null;
          if (key !== null) out.set(key, pairs.get(i + 1));
        }
      }
      const kidsRaw = node.get(PDFName.of('Kids'));
      const kids = kidsRaw instanceof PDFRef ? doc.context.lookup(kidsRaw) : kidsRaw;
      if (kids instanceof PDFArray) for (let i = 0; i < kids.size(); i++) stack.push(kids.get(i));
    }
    return out;
  }

  private resolveDestToPageNumber(
    doc: PDFDocument,
    dest: unknown,
    pageIndexByRef: Map<string, number>,
    namedDests: Map<string, unknown>,
    depth: number
  ): number | null {
    if (depth > 3 || dest === undefined || dest === null) return null;
    const d = dest instanceof PDFRef ? doc.context.lookup(dest) : dest;
    if (d instanceof PDFString || d instanceof PDFHexString) {
      return this.resolveDestToPageNumber(doc, namedDests.get(d.decodeText()), pageIndexByRef, namedDests, depth + 1);
    }
    if (d instanceof PDFName) {
      return this.resolveDestToPageNumber(doc, namedDests.get(d.toString()), pageIndexByRef, namedDests, depth + 1);
    }
    if (d instanceof PDFDict) {
      return this.resolveDestToPageNumber(doc, d.get(PDFName.of('D')), pageIndexByRef, namedDests, depth + 1);
    }
    if (d instanceof PDFArray && d.size() > 0) {
      const target = d.get(0);
      if (target instanceof PDFRef) return pageIndexByRef.get(target.toString()) ?? null;
      if (target instanceof PDFNumber) return target.asNumber() + 1; // legacy 0-indexed page-number form
    }
    return null;
  }

  /**
   * Extracts a Link annotation's own /A /GoToR ("go to remote" -- a
   * destination in a DIFFERENT file, as opposed to /GoTo's same-file page
   * target) file specification, as a bare filename. Real shape confirmed
   * on corpus title T6: 188 of 231 links_without_contents instances are a
   * cross-reference to a companion title in the same series, exported by
   * InDesign as /GoToR rather than a /URI -- fully deterministic (the
   * target filename is already in the action dict, nothing to guess), so
   * worth resolving the same way getLinkUri/getLinkDestinationPageNumber
   * are. The file spec's own /F can be a bare string or a dict with /F
   * and/or /UF entries (PDF32000 §7.11.3) -- /UF (Unicode) preferred when
   * present. Strips any directory component: only the base filename is a
   * meaningful accessible description, and a full local path is never
   * appropriate to surface. Returns null for anything else (no /A, a
   * /GoToR with no resolvable /F, or an action that isn't /GoToR at all).
   */
  getLinkExternalFileName(doc: PDFDocument, annot: PDFDict): string | null {
    const actionRaw = annot.get(PDFName.of('A'));
    const action = actionRaw instanceof PDFRef ? doc.context.lookup(actionRaw) : actionRaw;
    if (!(action instanceof PDFDict) || action.get(PDFName.of('S'))?.toString() !== '/GoToR') return null;

    const fRaw = action.get(PDFName.of('F'));
    const f = fRaw instanceof PDFRef ? doc.context.lookup(fRaw) : fRaw;

    let fileName: string | null = null;
    if (f instanceof PDFString || f instanceof PDFHexString) {
      fileName = f.decodeText();
    } else if (f instanceof PDFDict) {
      const uf = f.get(PDFName.of('UF'));
      const plainF = f.get(PDFName.of('F'));
      const entry = uf ?? plainF;
      if (entry instanceof PDFString || entry instanceof PDFHexString) fileName = entry.decodeText();
    }
    if (!fileName) return null;

    const base = fileName.split(/[\\/]/).pop();
    return base || null;
  }

  /**
   * Extracts a Link annotation's own /A /GoToR destination's page-number
   * component -- the remote file's own /D array, first element, when it's
   * a plain PDFNumber (PDF32000 §7.11.3's legacy 0-indexed page-number
   * form, same shape resolveDestToPageNumber already follows for an
   * internal /GoTo). A /D whose first element is a PDFRef targets an
   * object in the REMOTE file's own context, which this document's
   * doc.context can never resolve -- returns null rather than guessing.
   * Returns the RAW 0-indexed value exactly as authored, against the
   * REMOTE file's own page count/ordering -- never this document's.
   * Confirmed on a real corpus document: reusing it directly as a
   * same-document page index is unsafe even when numerically in bounds, so
   * pdf-structure-writer.service.ts's fixDeadLinkRetarget never does;
   * this is exposed for diagnostic context only (e.g. AuditIssue.
   * deadLinkRetargetData.externalDestPageIndex, surfaced to the operator
   * for manual review).
   */
  getGoToRDestPageIndex(doc: PDFDocument, annot: PDFDict): number | null {
    const actionRaw = annot.get(PDFName.of('A'));
    const action = actionRaw instanceof PDFRef ? doc.context.lookup(actionRaw) : actionRaw;
    if (!(action instanceof PDFDict) || action.get(PDFName.of('S'))?.toString() !== '/GoToR') return null;

    const destRaw = action.get(PDFName.of('D'));
    const dest = destRaw instanceof PDFRef ? doc.context.lookup(destRaw) : destRaw;
    if (!(dest instanceof PDFArray) || dest.size() === 0) return null;
    const target = dest.get(0);
    return target instanceof PDFNumber ? target.asNumber() : null;
  }

  /**
   * Set a form field's tooltip (/TU) by matching its fully qualified /T
   * (name) against the field name pdf-form.validator.ts records verbatim in
   * the issue's context — an exact, unambiguous key, unlike the positional
   * matching setLinkAltText has to fall back to. Recurses into hierarchical
   * /Kids to build the qualified name (e.g. "person.email") the validator
   * reports. Fields with no /T at all (context records the literal
   * placeholder "(unnamed)") can't be matched by name and are reported as a
   * clean failure rather than guessed at.
   */
  async setFormFieldTooltip(
    doc: PDFDocument,
    issue: AuditIssue,
    tooltip: string
  ): Promise<ModificationResult> {
    try {
      const fieldName = issue.context?.match(/Field name: "([^"]+)"/)?.[1];
      if (!fieldName) {
        return {
          success: false,
          description: 'Field name not available',
          error: 'Issue context has no "Field name" to match against',
        };
      }
      // pdf-form.validator.ts writes the literal placeholder "(unnamed)" for
      // a field with no /T at all -- there's no name to match on, and (unlike
      // renameBookmark's empty-title case) an empty/absent /T isn't a safe
      // unique match either, since multiple unnamed fields can coexist. Fail
      // honestly rather than silently matching the wrong field.
      if (fieldName === '(unnamed)') {
        return {
          success: false,
          description: 'Field has no name to match against',
          error: 'This field has no /T (name) at all, so it cannot be located by name — positional matching is not implemented for form fields',
        };
      }

      const catalog = doc.context.lookup(doc.context.trailerInfo.Root);
      if (!(catalog instanceof PDFDict)) {
        return { success: false, description: 'No catalog', error: 'Document has no catalog' };
      }
      const acroFormRaw = catalog.get(PDFName.of('AcroForm'));
      const acroForm = acroFormRaw instanceof PDFDict ? acroFormRaw : acroFormRaw ? doc.context.lookup(acroFormRaw) : null;
      if (!(acroForm instanceof PDFDict)) {
        return { success: false, description: 'No AcroForm', error: 'Document has no AcroForm dictionary' };
      }
      const fieldsRaw = acroForm.get(PDFName.of('Fields'));
      const fields = fieldsRaw instanceof PDFArray ? fieldsRaw : fieldsRaw ? doc.context.lookup(fieldsRaw) : null;
      if (!(fields instanceof PDFArray)) {
        return { success: false, description: 'No form fields', error: 'AcroForm has no /Fields' };
      }

      // Hierarchical AcroForms represent a field like "person.email" as a
      // top-level /T "person" dict with a /Kids child /T "email" -- the
      // fully qualified name (what pdf-form.validator.ts reports, matching
      // pdf.js's own convention) only exists by joining parent and child
      // partial names with '.'. Recurses into every /Kids array regardless
      // of whether the kids are sub-fields or just widget appearances of a
      // terminal field (an appearance-only kid has no /T, so it can only
      // ever match by inheriting its parent's already-checked qualifiedName
      // — harmless, not wrong, to still recurse into it).
      const findByQualifiedName = (arr: PDFArray, parentName: string): PDFDict | null => {
        for (let i = 0; i < arr.size(); i++) {
          const ref = arr.get(i);
          const field = ref instanceof PDFRef ? doc.context.lookup(ref) : ref;
          if (!(field instanceof PDFDict)) continue;
          const partialEntry = field.get(PDFName.of('T'));
          const partial =
            partialEntry instanceof PDFString || partialEntry instanceof PDFHexString
              ? partialEntry.decodeText()
              : undefined;
          const qualifiedName = partial !== undefined ? (parentName ? `${parentName}.${partial}` : partial) : parentName;
          if (qualifiedName && qualifiedName === fieldName) return field;

          const kidsRaw = field.get(PDFName.of('Kids'));
          const kids = kidsRaw instanceof PDFArray ? kidsRaw : kidsRaw ? doc.context.lookup(kidsRaw) : null;
          if (kids instanceof PDFArray) {
            const found = findByQualifiedName(kids, qualifiedName);
            if (found) return found;
          }
        }
        return null;
      };
      const target = findByQualifiedName(fields, '');

      if (!target) {
        return {
          success: false,
          description: 'Form field not found',
          error: `No field named "${fieldName}" in AcroForm/Fields`,
        };
      }

      const tuEntry = target.get(PDFName.of('TU'));
      const before =
        tuEntry instanceof PDFString || tuEntry instanceof PDFHexString ? tuEntry.decodeText() : 'None';
      // PDFHexString (not PDFString) so non-Latin/backslash/paren characters
      // in the tooltip round-trip correctly -- see setLinkAltText's doc comment.
      target.set(PDFName.of('TU'), PDFHexString.fromText(tooltip));

      logger.info(`[PdfModifier] Set tooltip on form field "${fieldName}"`);

      return {
        success: true,
        description: `Set tooltip on field "${fieldName}"`,
        before,
        after: tooltip,
      };
    } catch (error) {
      return {
        success: false,
        description: 'Failed to set form field tooltip',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Rename an existing bookmark (Outline item) by matching its current
   * /Title against the title pdf-bookmark.validator.ts records verbatim in
   * the issue's context. Walks the existing /Outlines First/Next chain —
   * generateBookmarksFromHeadings in pdf-structure-writer.service.ts only
   * ever builds a brand-new tree from headings, it never reads an existing
   * one, so renaming needs its own traversal.
   *
   * Titles aren't a stable identity (the validator/issue carry no ref or
   * occurrence index): when a title is duplicated -- exactly the case this
   * suggestion type exists for, e.g. several generic "Section" bookmarks --
   * multiple Outline items can match. Renaming the first depth-first hit in
   * that case would silently rename the wrong bookmark, so this fails
   * instead when the match isn't unique.
   */
  async renameBookmark(
    doc: PDFDocument,
    issue: AuditIssue,
    newTitle: string
  ): Promise<ModificationResult> {
    try {
      const rawOldTitle = issue.context?.match(/Bookmark title: "([^"]*)"/)?.[1];
      if (rawOldTitle === undefined) {
        return {
          success: false,
          description: 'Bookmark title not available',
          error: 'Issue context has no "Bookmark title" to match against',
        };
      }
      // pdf-bookmark.validator.ts writes the literal placeholder "(empty)"
      // into context for a genuinely empty title, not an empty string --
      // map it back so an empty /Title can still be matched.
      const oldTitle = rawOldTitle === '(empty)' ? '' : rawOldTitle;

      const outlinesRaw = doc.catalog.get(PDFName.of('Outlines'));
      const outlines = outlinesRaw instanceof PDFDict ? outlinesRaw : outlinesRaw ? doc.context.lookup(outlinesRaw) : null;
      if (!(outlines instanceof PDFDict)) {
        return { success: false, description: 'No outlines', error: 'Document has no /Outlines' };
      }

      const decodeTitle = (item: PDFDict): string | null => {
        const t = item.get(PDFName.of('Title'));
        return t instanceof PDFHexString || t instanceof PDFString ? t.decodeText() : null;
      };

      // Depth-first First -> Next walk collecting every match, not just the
      // first -- visited guards against a cycle in a malformed document
      // (Outline trees are small, so this is cheap).
      const visited = new Set<number>();
      const matches: PDFDict[] = [];
      const visit = (raw: unknown): void => {
        let item: unknown = raw;
        if (raw instanceof PDFRef) {
          if (visited.has(raw.objectNumber)) return;
          visited.add(raw.objectNumber);
          item = doc.context.lookup(raw);
        }
        if (!(item instanceof PDFDict)) return;
        if (decodeTitle(item) === oldTitle) matches.push(item);
        const first = item.get(PDFName.of('First'));
        if (first) visit(first);
        const next = item.get(PDFName.of('Next'));
        if (next) visit(next);
      };
      const firstChild = outlines.get(PDFName.of('First'));
      if (firstChild) visit(firstChild);

      if (matches.length === 0) {
        return {
          success: false,
          description: 'Bookmark not found',
          error: `No bookmark titled "${rawOldTitle}" in /Outlines`,
        };
      }
      if (matches.length > 1) {
        return {
          success: false,
          description: 'Ambiguous bookmark match',
          error: `${matches.length} bookmarks are titled "${rawOldTitle}" in /Outlines -- refusing to guess which one to rename`,
        };
      }

      matches[0].set(PDFName.of('Title'), PDFHexString.fromText(newTitle));

      logger.info(`[PdfModifier] Renamed bookmark "${rawOldTitle}" -> "${newTitle}"`);

      return {
        success: true,
        description: `Renamed bookmark to "${newTitle}"`,
        before: rawOldTitle,
        after: newTitle,
      };
    } catch (error) {
      return {
        success: false,
        description: 'Failed to rename bookmark',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Get the StructTreeRoot PDFDict, resolving indirect references.
   * Adobe AutoTag PDFs store StructTreeRoot as an indirect PDFRef in the catalog.
   */
  private getStructTreeRoot(doc: PDFDocument): PDFDict | null {
    const raw = doc.catalog.get(PDFName.of('StructTreeRoot'));
    if (!raw) return null;
    const resolved = raw instanceof PDFDict ? raw : doc.context.lookup(raw);
    return resolved instanceof PDFDict ? resolved : null;
  }

  /**
   * Resolves a structure element's /Pg reference, searching its own subtree
   * when the element itself carries none. Seam C's tagging (confirmed via a
   * real trial document) never puts /Pg on composite elements like /Table --
   * only on leaf row/cell descendants (e.g. the first /TH) -- so a direct
   * el.get('Pg') on the element itself is empty even though the element is
   * unambiguously scoped to one page. For a real subset of elements (14 of
   * 189 /Table elements on that same trial document) even this subtree
   * search finds nothing -- confirmed genuinely missing tag data, not a
   * search-depth issue (re-tested with maxDepth unbounded, same result) --
   * see resolvesToPageViaMcid below for the fallback this enables for those.
   */
  private resolveElementPageRef(el: PDFDict, doc: PDFDocument, maxDepth = 6): ReturnType<PDFDict['get']> {
    const direct = el.get(PDFName.of('Pg'));
    if (direct) return direct;
    if (maxDepth <= 0) return undefined;

    const kids = el.get(PDFName.of('K'));
    const children: PDFDict[] = [];
    if (kids instanceof PDFArray) {
      for (let i = 0; i < kids.size(); i++) {
        const kid = kids.get(i);
        const resolved = kid instanceof PDFDict ? kid : doc.context.lookup(kid);
        if (resolved instanceof PDFDict) children.push(resolved);
      }
    } else if (kids instanceof PDFDict) {
      children.push(kids);
    } else if (kids) {
      const resolved = doc.context.lookup(kids);
      if (resolved instanceof PDFDict) children.push(resolved);
    }

    for (const child of children) {
      const pg = child.get(PDFName.of('Pg'));
      if (pg) return pg;
    }
    for (const child of children) {
      const nested = this.resolveElementPageRef(child, doc, maxDepth - 1);
      if (nested) return nested;
    }
    return undefined;
  }

  /**
   * Every leaf MCID this element's subtree references, walking /K
   * recursively -- both a bare integer entry (e.g. a /TD whose /K is just
   * `3`) and an MCR (marked-content reference) dict's own /MCID attribute.
   * Depth-bounded (8) purely as a recursion-safety guard, not a discovered
   * data boundary -- every real leaf MCID seen so far sits at depth 2-3
   * (e.g. Table > TR > TD > 3).
   */
  private collectLeafMcids(el: PDFDict, doc: PDFDocument, maxDepth = 8, out: number[] = []): number[] {
    if (maxDepth <= 0) return out;
    const kids = el.get(PDFName.of('K'));
    const items: unknown[] = kids instanceof PDFArray
      ? Array.from({ length: kids.size() }, (_, i) => kids.get(i))
      : kids ? [kids] : [];

    for (const item of items) {
      const resolved = item instanceof PDFRef ? doc.context.lookup(item) : item;
      if (resolved instanceof PDFNumber) {
        out.push(resolved.asNumber());
      } else if (resolved instanceof PDFDict) {
        const mcidAttr = resolved.get(PDFName.of('MCID'));
        if (mcidAttr instanceof PDFNumber) {
          out.push(mcidAttr.asNumber());
        } else {
          this.collectLeafMcids(resolved, doc, maxDepth - 1, out);
        }
      }
    }
    return out;
  }

  /**
   * Verifies a structure element genuinely belongs to `targetPage` via
   * content-stream evidence, for elements resolveElementPageRef can't place
   * at all (no /Pg anywhere in its own subtree -- see that method's doc
   * comment). MCIDs are page-scoped by PDF spec, so a leaf MCID this element
   * references being opened (`<< /MCID n >> BDC`) in targetPage's own
   * content stream is real, spec-legal evidence the element's content lives
   * there, independent of whether any /Pg attribute exists at all.
   *
   * Deliberately only ever used as a fallback when resolveElementPageRef
   * returns nothing (see setTableSummary/setAltText/setActualText) -- never
   * to override a /Pg-based resolution that confidently (if perhaps
   * incorrectly, e.g. via a separate structure-tree/layout-detection
   * mismatch) points elsewhere. Overriding a confident-but-possibly-wrong
   * /Pg with a merely-plausible MCID coincidence would trade one class of
   * mistargeting risk for another, less understood one.
   *
   * Because MCID numbering restarts per page, a single shared number is not
   * proof of ownership on its own -- the fully rigorous check (real
   * findings, not a false positive) is to resolve MCID -> StructElem via
   * the page's own /StructParents index into /StructTreeRoot's /ParentTree
   * and confirm it points back at `el`, rather than at numeric equality
   * against page content alone. That's a real, separate capability (a
   * number-tree walk, not a regex), out of scope for this fallback.
   *
   * Requiring a strict MAJORITY of the element's own leaf MCIDs (not just
   * one, but deliberately not literally all either) to independently
   * coincide with targetPage's content is the cheap mitigation taken here
   * instead. Requiring only one was rejected: for a multi-cell table, an
   * unrelated page would need to coincidentally reuse just one of many
   * MCIDs, a real risk. Requiring literally every one was ALSO rejected
   * (found in review, and correct): a table whose rows genuinely straddle a
   * page boundary -- already a known, documented gap in this codebase's own
   * layout-vs-structure-tree table matching (structure-analyzer.service.ts's
   * consumeNextTable, and its "_dup" disambiguation) -- can have some
   * leaf MCIDs truly on one page and others truly on the next; requiring
   * ALL of them to match either page would make BOTH candidate pages fail,
   * even though most of the table's content, and its id's own layout-
   * detected page, is genuinely and unambiguously there. A majority is
   * right-sized for both failure modes: it still requires more than a
   * single coincidental collision to false-positive, while tolerating a
   * legitimately-split table's minority of spillover rows on the
   * neighboring page. A single-MCID element (a Figure, a Formula) needs
   * that one MCID to match either way -- no worse off than before.
   */
  private resolvesToPageViaMcid(el: PDFDict, doc: PDFDocument, targetPage: number): boolean {
    const mcids = this.collectLeafMcids(el, doc);
    if (mcids.length === 0) return false;
    const pageMcids = pageContentMcids(doc, targetPage);
    if (!pageMcids) return false;
    const matchCount = mcids.filter(mcid => pageMcids.has(mcid)).length;
    return matchCount > mcids.length / 2;
  }

  /**
   * Collect all structure elements of specific types from the structure tree.
   */
  private findStructureElementsByType(
    root: PDFDict,
    types: Set<string>,
    context: import('pdf-lib').PDFContext
  ): PDFDict[] {
    const results: PDFDict[] = [];
    this.traverseStructTree(root, types, context, results);
    return results;
  }

  private traverseStructTree(
    element: unknown,
    types: Set<string>,
    context: import('pdf-lib').PDFContext,
    results: PDFDict[]
  ): void {
    if (element instanceof PDFRef) {
      const resolved = context.lookup(element);
      if (resolved) this.traverseStructTree(resolved, types, context, results);
      return;
    }

    if (element instanceof PDFArray) {
      for (let i = 0; i < element.size(); i++) {
        this.traverseStructTree(element.get(i), types, context, results);
      }
      return;
    }

    if (element instanceof PDFDict) {
      const sType = element.get(PDFName.of('S'));
      if (sType instanceof PDFName) {
        const typeName = sType.asString().replace(/^\//, '');
        if (types.has(typeName)) {
          results.push(element);
        }
      }
      // Recurse into children
      const k = element.get(PDFName.of('K'));
      if (k) this.traverseStructTree(k, types, context, results);
    }
  }

  // ─── XMP / PDF-UA ─────────────────────────────────────────────────────────

  /**
   * Write or patch the PDF /Metadata XMP stream.
   * Path A (no existing metadata): uses MINIMAL_XMP_TEMPLATE with string patching.
   * Path B (existing metadata): parses with fast-xml-parser, applies patches, serialises back.
   * Falls back to Path A if parsing fails (logs warning).
   */
  async writeXmpStream(doc: PDFDocument, patches: Record<string, string>): Promise<void> {
    const existingRef = doc.catalog.get(PDFName.of('Metadata'));
    let xmpXml: string;

    if (existingRef) {
      try {
        const rawStream = doc.context.lookup(existingRef);
        if (!(rawStream instanceof PDFRawStream)) throw new Error('Metadata is not a raw stream');
        // Must decompress via the stream's own /Filter (e.g. FlateDecode) --
        // rawStream.contents are the ENCODED bytes, not the XML text. Reading
        // them directly as UTF-8 silently mangles a compressed stream into
        // garbage full of U+FFFD replacement characters -- confirmed live on
        // a real document (T5 trial): writePdfUaIdentifier reported
        // success every one of 10 real Auto Mode rounds, but the on-disk XMP
        // never actually changed. fast-xml-parser does NOT throw on that
        // garbage (see the rdfRdf-not-found check below), so the old code
        // silently fell through this try block writing the same content back
        // unchanged, with no error ever surfacing.
        const raw = Buffer.from(decodePDFRawStream(rawStream).decode()).toString('utf8');

        const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
        const parsed = parser.parse(raw) as Record<string, unknown>;

        // Locate the rdf:Description node and apply patches as child elements.
        //
        // Real-world XMP commonly has MULTIPLE sibling <rdf:Description>
        // elements under <rdf:RDF> (one per namespace group -- Adobe's own
        // exporters do this routinely), which fast-xml-parser represents as
        // an ARRAY, not a single object. Confirmed live on a real document
        // (Army trial): writePdfUaIdentifier reported success, but the saved
        // PDF never contained "pdfuaid" anywhere -- the old code below
        // treated `desc` as a plain object unconditionally; when it was
        // actually an array, `desc[key] = value` set a non-index string
        // property on the array, which XMLBuilder silently drops on
        // re-serialization (an array only serializes its own indexed
        // elements back to repeated XML nodes). Fix: append a NEW
        // <rdf:Description> (with a proper namespace declaration for the
        // prefix being patched) instead of merging into an ambiguous array.
        const xmpmeta = findChildByNamespaceUri(parsed, XMP_META_NAMESPACE_URI);
        const rdfRdf = xmpmeta ? findChildByNamespaceUri(xmpmeta, RDF_NAMESPACE_URI) : undefined;
        if (!rdfRdf) {
          // fast-xml-parser does not throw on unparseable/non-XML input --
          // it silently returns a degenerate object (e.g. the whole garbled
          // string as one bogus self-closing tag). Without this check, that
          // falls through as a "successful" no-op: patches are silently
          // never applied (nothing here to attach them to), yet the garbage
          // gets rebuilt and written straight back as the new stream, so
          // every subsequent round repeats the exact same silent no-op
          // forever. Throwing routes into the catch block below, which
          // regenerates valid XMP from MINIMAL_XMP_TEMPLATE instead.
          throw new Error('Existing /Metadata stream did not parse into a recognizable x:xmpmeta/rdf:RDF structure');
        }

        {
          const existingDesc = rdfRdf['rdf:Description'];
          // Codex/CodeRabbit finding on this same PR, confirmed real: the
          // first version of this map only knew 'pdfuaid', so patching
          // dc:title (deriveAndSetTitle's own call to this same method)
          // against a multi-description document would append <dc:title>
          // with NO xmlns:dc declared anywhere -- namespace-invalid XMP,
          // for exactly the same reason the pdfuaid bug this PR fixes
          // happened in the first place. Every prefix this method is ever
          // called with (see its own call sites) must be listed here.
          const XMP_NAMESPACE_URIS: Record<string, string> = {
            pdfuaid: 'http://www.aiim.org/pdfua/ns/id/',
            dc: 'http://purl.org/dc/elements/1.1/',
          };
          const namespaceUri = (prefix: string): string | undefined => XMP_NAMESPACE_URIS[prefix];

          if (Array.isArray(existingDesc)) {
            // Real incident, T5.pdf (2026-09-25): this
            // branch unconditionally appended a NEW <rdf:Description> on
            // EVERY call, even when one already declaring the target
            // namespace already existed -- across repeated Auto Mode
            // rounds (each re-triggering writePdfUaIdentifier for its own,
            // separate reasons), the same document accumulated 9 redundant
            // <rdf:Description xmlns:pdfuaid=...><pdfuaid:part>1</...>
            // blocks, all asserting the identical value. Harmless to a
            // graph-merge-based RDF reader, but wasteful and a sign this
            // method was never idempotent. Now searches for an existing
            // sibling that already declares the patch key's own namespace
            // and updates it in place; only creates a new sibling for
            // prefixes with no existing home.
            const descArr = existingDesc as unknown[];
            const remaining: Record<string, string> = {};
            for (const [key, value] of Object.entries(patches)) {
              const prefix = key.split(':')[0];
              const xmlnsKey = `@_xmlns:${prefix}`;
              const canonicalUri = namespaceUri(prefix);
              // Two CodeRabbit findings on this same PR, both confirmed real:
              // (1) valid RDF can have an empty/self-closing sibling
              // <rdf:Description/>, which fast-xml-parser represents as a
              // bare '' string, not an object -- the `in` operator throws on
              // that, and the enclosing catch would treat the WHOLE stream
              // as unparseable, silently deleting every real metadata field
              // via the template fallback. (2) matching on the xmlns KEY
              // alone (ignoring its VALUE) could select a sibling that binds
              // the same lexical prefix to a DIFFERENT, non-canonical URI --
              // writing the patch there would report success while landing
              // in the wrong namespace entirely.
              const target = descArr.find((d): d is Record<string, unknown> => {
                if (typeof d !== 'object' || d === null) return false;
                const declared = (d as Record<string, unknown>)[xmlnsKey];
                return declared !== undefined ? declared === canonicalUri : false;
              });
              if (target) {
                setXmpPropertyValue(target, key, value);
              } else {
                remaining[key] = value;
              }
            }
            if (Object.keys(remaining).length > 0) {
              const newDesc: Record<string, unknown> = { '@_rdf:about': '' };
              for (const [key, value] of Object.entries(remaining)) {
                const uri = namespaceUri(key.split(':')[0]);
                if (uri) newDesc[`@_xmlns:${key.split(':')[0]}`] = uri;
                setXmpPropertyValue(newDesc, key, value);
              }
              descArr.push(newDesc);
            }
          } else {
            let desc = existingDesc as Record<string, unknown> | undefined;
            if (!desc) { desc = { '@_rdf:about': '' }; rdfRdf['rdf:Description'] = desc; }
            const remaining: Record<string, string> = {};
            for (const [key, value] of Object.entries(patches)) {
              const prefix = key.split(':')[0];
              const xmlnsKey = `@_xmlns:${prefix}`;
              const canonicalUri = namespaceUri(prefix);
              const declared = desc[xmlnsKey];
              if (declared === undefined) {
                if (canonicalUri) desc[xmlnsKey] = canonicalUri;
                setXmpPropertyValue(desc, key, value);
              } else if (declared === canonicalUri) {
                setXmpPropertyValue(desc, key, value);
              } else {
                // Same wrong-namespace conflict the array branch above
                // guards against: this single Description already binds
                // the prefix to a DIFFERENT URI -- writing here would land
                // the patch in the wrong namespace. Promote to a second
                // sibling instead of corrupting the existing one.
                remaining[key] = value;
              }
            }
            if (Object.keys(remaining).length > 0) {
              const newDesc: Record<string, unknown> = { '@_rdf:about': '' };
              for (const [key, value] of Object.entries(remaining)) {
                const uri = namespaceUri(key.split(':')[0]);
                if (uri) newDesc[`@_xmlns:${key.split(':')[0]}`] = uri;
                setXmpPropertyValue(newDesc, key, value);
              }
              rdfRdf['rdf:Description'] = [desc, newDesc];
            }
          }
        }

        const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: '@_', format: true });
        xmpXml = builder.build(parsed) as string;
      } catch (e) {
        logger.warn(`[XMP] Failed to parse existing metadata stream, overwriting with template: ${e instanceof Error ? e.message : String(e)}`);
        xmpXml = applyXmpPatchesToTemplate(MINIMAL_XMP_TEMPLATE, patches);
      }
    } else {
      xmpXml = applyXmpPatchesToTemplate(MINIMAL_XMP_TEMPLATE, patches);
    }

    const bytes = Buffer.from(xmpXml, 'utf8');
    const stream = doc.context.stream(bytes, {
      Type: PDFName.of('Metadata'),
      Subtype: PDFName.of('XML'),
      Length: bytes.length,
    });
    doc.catalog.set(PDFName.of('Metadata'), doc.context.register(stream));

    // Real incident, T5.pdf (2026-09-25): every call
    // registers a BRAND NEW indirect object and repoints the catalog to it,
    // but never removes the object it just superseded. Across repeated
    // rounds this leaves every PAST version of the /Metadata stream
    // permanently embedded in the file as dead weight -- confirmed live: 10
    // separate /Type /Metadata objects (only the newest referenced by the
    // catalog) on a single real document, one per past write, each larger
    // than the last. doc.context.delete removes it from the object
    // registry entirely, so it's no longer written on the next save.
    //
    // CodeRabbit finding on this same PR, confirmed real: PDF permits
    // page-level metadata (a page's own /Metadata key, independent of the
    // document-level one at doc.catalog), and it's legal -- if unusual --
    // for that to point at the SAME object the catalog's own /Metadata
    // just referenced. doc.context.delete has no reference-counting of its
    // own: unconditionally deleting existingRef would leave that OTHER
    // reference dangling, and doc.save() would write a malformed PDF with
    // no object for it. Only delete once no other object's own /Metadata
    // key still points at it.
    if (existingRef instanceof PDFRef) {
      const stillReferenced = Array.from(doc.context.enumerateIndirectObjects()).some(([ref, obj]) => {
        if (ref === existingRef) return false;
        const dict = obj instanceof PDFDict ? obj : obj instanceof PDFRawStream ? obj.dict : null;
        const metadataRef = dict?.get(PDFName.of('Metadata'));
        return metadataRef instanceof PDFRef && metadataRef.toString() === existingRef.toString();
      });
      if (!stillReferenced) doc.context.delete(existingRef);
    }
  }

  /**
   * Write PDF/UA-1 identifier into the XMP metadata stream.
   * PDF/UA-1 only defines pdfuaid:part — no conformance qualifier (that's PDF/A, not PDF/UA).
   * PAC 2024 validates on pdfuaid:part=1 alone.
   * Matterhorn 28-002.
   */
  async writePdfUaIdentifier(doc: PDFDocument): Promise<ModificationResult> {
    try {
      await this.writeXmpStream(doc, { 'pdfuaid:part': '1' });
      logger.info('[PdfModifier] Written PDF/UA-1 identifier (pdfuaid:part=1)');
      return { success: true, description: 'Written PDF/UA-1 identifier (pdfuaid:part=1)' };
    } catch (error) {
      return { success: false, description: 'Failed to write PDF/UA identifier', error: String(error) };
    }
  }

  /**
   * Derive a meaningful document title and apply it to:
   *   - PDF Info dictionary (doc.setTitle)
   *   - ViewerPreferences.DisplayDocTitle = true
   *   - XMP dc:title
   * Covers Matterhorn 01-001, 01-002, 01-003, 01-004.
   *
   * Title priority: existing meaningful title → the title page's title
   * (title-page-text.ts, read by the caller, which has the pdfjs document)
   * → first H1 text → filename stem. A stem that is itself filename-like
   * ("Name_123456_<isbn>") is never set: the document is left as it is and
   * the WCAG-2.4.2 guidance suggestion stays open for a person to resolve.
   */
  async deriveAndSetTitle(
    doc: PDFDocument,
    fileNameStem: string,
    options: { titlePageTitle?: string | null } = {},
  ): Promise<ModificationResult> {
    const existing = doc.getTitle();
    let derivedTitle: string;
    if (existing && !isFilenameLikeTitle(existing)) {
      // Existing title is already meaningful — still ensure DisplayDocTitle and dc:title are set
      derivedTitle = existing;
    } else {
      const titlePage = options.titlePageTitle?.trim();
      const h1 = this.extractFirstH1Text(doc)?.trim();
      const found = (titlePage && !isFilenameLikeTitle(titlePage) ? titlePage : null) ?? (h1 && !isFilenameLikeTitle(h1) ? h1 : null);
      const stem = fileNameStem.trim();
      if (!found && (!stem || isFilenameLikeTitle(stem))) {
        logger.info('[PdfModifier] No title page or H1, and the file name is not a title: title left unchanged');
        return {
          success: false,
          description: 'No title source found; the file name is not a usable title, so the title was left unchanged',
          before: existing || 'Not set',
          after: existing || 'Not set',
        };
      }
      derivedTitle = found ?? stem;
    }
    return this.setDocumentTitle(doc, derivedTitle);
  }

  /**
   * Sets the title in all three places a viewer or checker reads it: the
   * Info dictionary, XMP dc:title, and DisplayDocTitle (so the title, not
   * the file name, shows in the title bar).
   */
  async setDocumentTitle(doc: PDFDocument, title: string): Promise<ModificationResult> {
    try {
      const before = doc.getTitle() || 'Not set';
      doc.setTitle(title);
      await this.setDisplayDocTitle(doc, true);
      await this.writeXmpStream(doc, { 'dc:title': title });

      logger.info(`[PdfModifier] Set document title: "${title}"`);
      return {
        success: true,
        description: `Set document title to '${title}'`,
        before,
        after: title,
      };
    } catch (error) {
      return { success: false, description: 'Failed to set document title', error: String(error) };
    }
  }

  /**
   * Extract the text content of the first H1 structure element.
   * Reads ActualText or Alt attribute; MCID content stream parsing is deferred.
   * Returns null if no H1 found or text cannot be determined.
   */
  extractFirstH1Text(doc: PDFDocument): string | null {
    try {
      const structRoot = this.getStructTreeRoot(doc);
      if (!structRoot) return null;

      const h1Elements = this.findStructureElementsByType(structRoot, new Set(['H1', 'H']), doc.context);
      if (h1Elements.length === 0) return null;

      const first = h1Elements[0];

      // Try ActualText attribute
      const actualText = first.get(PDFName.of('ActualText'));
      if (actualText instanceof PDFString) {
        const text = actualText.decodeText().trim();
        if (text.length > 0) return text;
      }

      // Try Alt attribute
      const alt = first.get(PDFName.of('Alt'));
      if (alt instanceof PDFString) {
        const text = alt.decodeText().trim();
        if (text.length > 0) return text;
      }

      return null;
    } catch {
      return null;
    }
  }
}

// Export singleton instance
export const pdfModifierService = new PdfModifierService();
