/**
 * Structure-tree-native table validator (QC Theme E, items 1 and 2).
 *
 * Raises, for every /Table element in the structure tree (RoleMap-resolved,
 * at any depth, including one stored as a parent's single non-array /K):
 *
 * - TABLE-STRUCT-NO-HEADERS: the table has no TH cell at all. Acrobat's
 *   "Table headers" rule and PDF/UA 7.5 both fail it.
 * - TABLE-STRUCT-SUMMARY-MISSING: no Summary in the table's /Table-owner
 *   attribute dictionary, which is what Acrobat's "Table summary" rule
 *   reads. Raised at any table size (the layout-based TABLE-MISSING-SUMMARY
 *   only fires at 5+ rows or columns).
 * - TABLE-STRUCT-TRAILING-NOTE: the table's last row is a trailing
 *   source/attribution note (planTrailingSourceNoteMove -- F-16) that
 *   belongs outside the table's rows, structurally, as the table's own
 *   Caption (or, when the table already has one, as a paragraph placed
 *   right after it -- PDF/UA allows only one Caption per Table). Without
 *   this issue, applyTrailingSourceNoteMove is unreachable from a real
 *   job: nothing else in the codebase ever called it (confirmed live --
 *   certification run 2 left a real trailing-note row untouched).
 *
 * See table-struct-check.ts for why the layout-based table analysis misses
 * these. To avoid reporting the same defect twice, a table is skipped for a
 * defect when the layout-based table validator already raised an issue for
 * that same element (matched by its `table_p{page}_{index}` id): that older
 * path keeps its richer fixers (bold-evidence orientation, from-scratch
 * rebuild, layout-table artifacting) wherever it already fires. No older
 * path raises anything for a trailing source-note row, so
 * TABLE-STRUCT-TRAILING-NOTE has no owning-codes dedup list.
 */

import { AuditIssue } from '../../audit/base-audit.service';
import { ParsedPDF } from '../pdf-parser.service';
import { logger } from '../../../lib/logger';
import {
  findStructTables,
  tableStructElementId,
  planTrailingSourceNoteMove,
  TABLE_STRUCT_NO_HEADERS_CODE,
  TABLE_STRUCT_SUMMARY_MISSING_CODE,
  TABLE_STRUCT_TRAILING_NOTE_CODE,
} from '../table-struct-check';
import { isOneCellTable, planTableGrids } from '../tables/table-grid-audit';

/**
 * Layout-path codes that already own a table's header/structure fix.
 * Deliberately excludes MATTERHORN-15-005: that code's own fixer only
 * ever marks a table as a decorative Artifact (pdf-structure-writer.
 * service.ts) and never promotes headers, so it must not suppress this
 * validator's own TABLE-STRUCT-NO-HEADERS check -- a table wrongly
 * classified as layout-only by the older path previously lost its only
 * chance at a real header fix this way.
 */
const HEADER_OWNING_CODES = new Set([
  'MATTERHORN-15-001',
  'MATTERHORN-15-002',
  'TABLE-LAYOUT-UNTAGGED',
  'TABLE-HEADERS-INCOMPLETE',
  'TABLE-ACCESSIBILITY',
  'TABLE-INACCESSIBLE',
]);
/**
 * Header-owning codes whose own fix declines on a one-cell table (the whole
 * table tagged as one TD -- pdf-structure-writer.service.ts isOneCellTable)
 * and leaves it manual. They do not own a one-cell table's header defect:
 * TABLE-STRUCT-NO-HEADERS is raised anyway so the grid rebuild
 * (tables/table-grid-writer.ts) can fix it. Both issues are reported for
 * such a table until it is rebuilt (accepted double report; follow-up).
 */
const ONE_CELL_NOT_OWNING_CODES = new Set(['MATTERHORN-15-002', 'TABLE-ACCESSIBILITY']);
const HEADER_OWNING_CODES_ONE_CELL = new Set([...HEADER_OWNING_CODES].filter((c) => !ONE_CELL_NOT_OWNING_CODES.has(c)));

/** Layout-path codes that already own a table's summary fix (or mark it a layout table). */
const SUMMARY_OWNING_CODES = new Set([
  'TABLE-MISSING-SUMMARY',
  'MATTERHORN-15-003',
  'MATTERHORN-15-001',
  'MATTERHORN-15-005',
  'TABLE-LAYOUT-UNTAGGED',
]);

export interface TableStructValidationResult {
  issues: AuditIssue[];
  metadata: { totalTables: number; tablesWithoutHeaders: number; tablesWithoutSummary: number; tablesWithTrailingNote: number };
}

class PdfTableStructValidator {
  private issueCounter = 0;

  /**
   * @param existingTableIssues issues already raised by the layout-based
   *   table validator in this audit, used only to avoid duplicates.
   */
  async validate(parsedPdf: ParsedPDF, existingTableIssues: AuditIssue[] = []): Promise<TableStructValidationResult> {
    this.issueCounter = 0;
    const issues: AuditIssue[] = [];
    const tables = findStructTables(parsedPdf.pdfLibDoc);

    const codesByElement = new Map<string, Set<string>>();
    for (const i of existingTableIssues) {
      if (!i.element) continue;
      const set = codesByElement.get(i.element) ?? new Set<string>();
      set.add(i.code);
      codesByElement.set(i.element, set);
    }
    const ownedBy = (legacyId: string | null, owning: Set<string>): boolean => {
      if (!legacyId) return false;
      const codes = codesByElement.get(legacyId);
      return !!codes && [...codes].some((c) => owning.has(c));
    };

    // One-cell tables (every row in one TD) give the header fixer nothing to promote: plan
    // their real grid from the page (tables/table-grid-plan.ts) for the grid fixer.
    const headerOwners = (t: (typeof tables)[number]): Set<string> => (isOneCellTable(t) ? HEADER_OWNING_CODES_ONE_CELL : HEADER_OWNING_CODES);
    const gridCandidates = tables.filter((t) => isOneCellTable(t) && !ownedBy(t.legacyId, headerOwners(t)));
    const grids = gridCandidates.length > 0 && parsedPdf.pdfjsDoc
      ? await planTableGrids(parsedPdf.pdfLibDoc, parsedPdf.pdfjsDoc, gridCandidates)
      : new Map();

    let noHeaders = 0;
    let gridPlans = 0;
    let noSummary = 0;
    let trailingNote = 0;
    for (const t of tables) {
      const hasCells = t.rows.some((r) => r.length > 0);
      if (!hasCells) continue;
      const element = tableStructElementId(t.ref);
      const page = t.pageNumber ?? undefined;
      const label = t.caption ? `"${t.caption.slice(0, 60)}"` : `on page ${page ?? '?'}`;

      if (t.thCount === 0 && !ownedBy(t.legacyId, headerOwners(t))) {
        noHeaders++;
        const issue = this.issue({
          code: TABLE_STRUCT_NO_HEADERS_CODE,
          severity: 'serious',
          message: `Table ${label} (${element}) has no header cells: every cell is TD, so assistive technology cannot announce what each cell means`,
          suggestion: 'Tag the header row (and the header column, when rows are labelled) as TH with a Scope attribute.',
          element,
          page,
        });
        const planned = grids.get(t.ref.objectNumber);
        if (planned) {
          issue.tableGridData = planned.grid;
          issue.fullWidthRuleInBbox = planned.hasFullWidthRule;
          if (planned.grid.mode === 'grid') gridPlans++;
        }
        issues.push(issue);
      }
      if (!t.summary && !ownedBy(t.legacyId, SUMMARY_OWNING_CODES)) {
        noSummary++;
        issues.push(this.issue({
          code: TABLE_STRUCT_SUMMARY_MISSING_CODE,
          severity: 'minor',
          message: `Table ${label} (${element}) has no Summary attribute`,
          suggestion: 'Add a Summary to the table\'s /Table attributes describing what it contains.',
          element,
          page,
        }));
      }
      if (planTrailingSourceNoteMove(t)) {
        trailingNote++;
        issues.push(this.issue({
          code: TABLE_STRUCT_TRAILING_NOTE_CODE,
          severity: 'minor',
          message: `Table ${label} (${element})'s last row is a source/attribution note, not table data, and belongs outside the table's rows`,
          suggestion: 'Retag the trailing note row as the table\'s own Caption (its last child), or -- if the table already has a Caption -- move it into its own paragraph immediately after the table.',
          element,
          page,
        }));
      }
    }

    logger.info(
      `[PdfTableStructValidator] ${tables.length} table(s): ${noHeaders} without header cells (${gridPlans} with a planned grid), ${noSummary} without a Summary attribute, ${trailingNote} with a trailing source-note row`,
    );
    return { issues, metadata: { totalTables: tables.length, tablesWithoutHeaders: noHeaders, tablesWithoutSummary: noSummary, tablesWithTrailingNote: trailingNote } };
  }

  private issue(p: {
    code: string;
    severity: AuditIssue['severity'];
    message: string;
    suggestion: string;
    element: string;
    page: number | undefined;
  }): AuditIssue {
    return {
      id: `pdf-table-struct-${++this.issueCounter}`,
      source: 'pdf-table-struct',
      severity: p.severity,
      code: p.code,
      message: p.message,
      wcagCriteria: ['1.3.1'],
      location: p.page !== undefined ? `Page ${p.page}` : undefined,
      suggestion: p.suggestion,
      category: 'table',
      element: p.element,
      pageNumber: p.page,
    };
  }
}

export const pdfTableStructValidator = new PdfTableStructValidator();
