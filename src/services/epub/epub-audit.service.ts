import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import AdmZip from 'adm-zip';
import { logger } from '../../lib/logger';
import prisma from '../../lib/prisma';
import config from '../../config/index';
import { epubJSAuditor } from './epub-js-auditor.service';
import { runAce as runAceMicroservice, type AceRun } from './ace-client.service';
import { detectPublisherProfile } from './profiles/profile-detector.service';
import { NO_PROFILE, type PublisherProfile } from './profiles/types';
import { runPrhUkValidators } from './profiles/prh-uk';
import { captureIssueSnapshot, compareSnapshots, clearSnapshots } from '../../utils/issue-flow-logger';
import { getFixType } from '../../constants/fix-classification';
import { s3Service } from '../s3.service';
import { artifactService } from '../artifact.service';
import { attachDismissals } from '../issues/issue-dismissal.service';

const execFileAsync = promisify(execFile);

interface EpubMessage {
  severity: string;
  message: string;
  code?: string;
  location?: {
    path?: string;
    line?: number;
    column?: number;
  };
}

interface EpubCheckResult {
  isValid: boolean;
  epubVersion: string;
  errors: EpubMessage[];
  warnings: EpubMessage[];
  fatalErrors: EpubMessage[];
}

interface AceViolation {
  rule: string;
  impact: 'critical' | 'serious' | 'moderate' | 'minor';
  description: string;
  wcag?: string[];
  location?: string;
  html?: string;
}

interface AceResult {
  score: number;
  violations: AceViolation[];
  metadata: {
    conformsTo: string[];
    accessMode: string[];
    accessibilityFeature: string[];
    accessibilityHazard: string[];
    accessibilitySummary?: string;
  };
  outlines: {
    toc: unknown[];
    headings: unknown[];
  };
}

interface AccessibilityIssue {
  id: string;
  source: 'epubcheck' | 'ace' | 'js-auditor' | 'prh-uk';
  severity: 'critical' | 'serious' | 'moderate' | 'minor';
  code: string;
  message: string;
  wcagCriteria?: string[];
  location?: string;
  suggestion?: string;
  category?: string;
  element?: string;
  context?: string;
  // Per-instance dismissal metadata. Populated at the end of an audit
  // run from the IssueDismissal table when the issue's content-derived
  // instanceKey matches an operator dismissal. Dismissed issues are
  // STILL returned — the FE renders them at reduced opacity rather
  // than hiding them, so the operator can see what they've dismissed.
  dismissedAt?: string | null;
  dismissedBy?: string | null;
}

interface ScoreBreakdown {
  score: number;
  formula: string;
  weights: { critical: number; serious: number; moderate: number; minor: number };
  deductions: {
    critical: { count: number; points: number };
    serious: { count: number; points: number };
    moderate: { count: number; points: number };
    minor: { count: number; points: number };
  };
  totalDeduction: number;
  maxScore: number;
}

/** What the audit output records about the Ace run (no result body; that's aceResult). */
export type AceRunSummary =
  | { status: 'ran'; durationMs: number }
  | { status: 'not-run'; reason: string; message: string; durationMs: number; httpStatus?: number; serviceReason?: string };

export function summariseAceRun(run: AceRun): AceRunSummary {
  if (run.status === 'ran') return { status: 'ran', durationMs: run.durationMs };
  return {
    status: 'not-run',
    reason: run.reason,
    message: run.message,
    durationMs: run.durationMs,
    ...(run.httpStatus !== undefined && { httpStatus: run.httpStatus }),
    ...(run.serviceReason !== undefined && { serviceReason: run.serviceReason }),
  };
}

interface EpubAuditResult {
  jobId: string;
  fileName: string;
  epubVersion: string;
  isValid: boolean;
  isAccessible: boolean;
  score: number;
  scoreBreakdown: ScoreBreakdown;
  epubCheckResult: EpubCheckResult;
  aceResult: AceResult | null;
  /**
   * Whether Ace ran. 'not-run' (with its reason) is never a pass: the
   * result is not accessible, and an EPUB built from a certified PDF can't
   * be released, until a re-audit where Ace ran.
   */
  aceRun: AceRunSummary;
  /**
   * False when the score leaves out checks that didn't run (today: Ace).
   * Consumers must not show an incomplete score as a plain score.
   */
  scoreComplete: boolean;
  /** Why the score is incomplete, e.g. "Ace not run (timeout)"; absent when complete. */
  scoreIncompleteReason?: string;
  combinedIssues: AccessibilityIssue[];
  summary: {
    critical: number;
    serious: number;
    moderate: number;
    minor: number;
    total: number;
  };
  summaryBySource: {
    epubcheck: { critical: number; serious: number; moderate: number; minor: number; total: number };
    ace: { critical: number; serious: number; moderate: number; minor: number; total: number };
    'js-auditor': { critical: number; serious: number; moderate: number; minor: number; total: number; autoFixable: number };
    'prh-uk': { critical: number; serious: number; moderate: number; minor: number; total: number; autoFixable: number };
  };
  classificationStats: {
    autoFixable: number;
    quickFixable: number;
    manualRequired: number;
  };
  accessibilityMetadata: AceResult['metadata'] | null;
  /**
   * Publisher profile detected for this EPUB (e.g. PRH UK + Penguin imprint).
   * `publisher: null` means no profile matched — downstream PRH validators
   * (PR2+) should be skipped in that case.
   */
  publisherProfile: PublisherProfile;
  /**
   * Book title parsed from the OPF's `<dc:title>` element. Null when
   * the OPF can't be located or the element is missing/empty. The FE
   * uses this to pre-fill cover-alt quick-fix dialogs with the PRH
   * template `"Cover for [Book Title]."` — see the photo-alt-generator
   * service's `buildPrhCoverAlt` helper.
   */
  bookTitle: string | null;
  coverage: {
    totalFiles: number;
    filesScanned: number;
    percentage: number;
    fileCategories: {
      frontMatter: number;
      chapters: number;
      backMatter: number;
    };
  };
  auditedAt: Date;
}

class EpubAuditService {
  private epubCheckPath: string;
  private issueCounter = 0;

  constructor() {
    // Use project-local EPUBCheck JAR, fallback to env variable
    this.epubCheckPath = process.env.EPUBCHECK_PATH || 
      path.resolve(__dirname, '../../../lib/epubcheck/epubcheck.jar');
  }

  private parseMessages(messages: Array<Record<string, unknown>>): {
    errors: Array<{ severity: string; message: string; code?: string; location?: { path?: string; line?: number; column?: number } }>;
    warnings: Array<{ severity: string; message: string; code?: string; location?: { path?: string; line?: number; column?: number } }>;
    fatalErrors: Array<{ severity: string; message: string; code?: string; location?: { path?: string; line?: number; column?: number } }>;
  } {
    const normalizedMessages = messages
      .filter(m => m && typeof m === 'object')
      .map(m => {
        const rawSeverity = m.severity;
        const severity = typeof rawSeverity === 'string' ? rawSeverity.toLowerCase() : 'unknown';
        const message = typeof m.message === 'string' ? m.message : 'Unknown message';
        const code = typeof m.ID === 'string' ? m.ID : undefined;

        let location: { path?: string; line?: number; column?: number } | undefined;
        if (Array.isArray(m.locations) && m.locations.length > 0) {
          const loc = m.locations[0] as Record<string, unknown> | null;
          if (loc && typeof loc === 'object') {
            location = {
              path: typeof loc.path === 'string' ? loc.path : undefined,
              line: typeof loc.line === 'number' ? loc.line : undefined,
              column: typeof loc.column === 'number' ? loc.column : undefined,
            };
          }
        }

        return { severity, message, code, location };
      });

    return {
      errors: normalizedMessages.filter(m => m.severity === 'error'),
      warnings: normalizedMessages.filter(m => m.severity === 'warning'),
      fatalErrors: normalizedMessages.filter(m => m.severity === 'fatal'),
    };
  }

  async runAudit(buffer: Buffer, jobId: string, fileName: string): Promise<EpubAuditResult> {
    this.issueCounter = 0;
    clearSnapshots();
    
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'epub-audit-'));
    const safeFileName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_') || 'upload.epub';
    const epubPath = path.join(tempDir, safeFileName);
    
    try {
      await fs.promises.writeFile(epubPath, buffer);

      const epubCheckResult = await this.runEpubCheck(epubPath);

      // Ace (microservice). A failure is recorded as "not run", never as no issues.
      const aceRun = await runAceMicroservice(buffer, fileName);
      const aceResult: AceResult | null = aceRun.status === 'ran' ? aceRun.result : null;
      if (aceResult) {
        logger.info(`ACE audit complete: score=${aceResult.score}, violations=${aceResult.violations.length}`);
      } else if (aceRun.status === 'not-run') {
        logger.warn(`ACE not run for job ${jobId} (${aceRun.reason}): ${aceRun.message}`);
      }

      const combinedIssues = this.combineResults(epubCheckResult, aceResult);

      captureIssueSnapshot('1_AFTER_COMBINE_EPUBCHECK_ACE', combinedIssues as unknown as Record<string, unknown>[], true);

      logger.info('\nJS AUDITOR INTEGRATION:');
      try {
        const jsResult = await epubJSAuditor.audit(buffer);
        
        logger.info(`  JS Auditor found: ${jsResult.issues.length} issues`);
        logger.info(`  Before merge, combined has: ${combinedIssues.length} issues`);
        
        const existingKeys = new Set(combinedIssues.map(i => 
          `${i.code}:${i.location || ''}:${i.source || ''}`
        ));
        
        logger.info(`  Existing keys count: ${existingKeys.size}`);
        
        let jsAddedCount = 0;
        let jsSkippedCount = 0;
        const skippedJsIssues: Array<{code: string; location: string; matchedKey: string}> = [];
        
        for (const issue of jsResult.issues) {
          const key = `${issue.code}:${issue.location || ''}:js-auditor`;
          const keyWithoutSource = `${issue.code}:${issue.location || ''}`;
          
          const matchedKey = [...existingKeys].find(existingKey => 
            existingKey.startsWith(keyWithoutSource)
          );
          
          if (!matchedKey) {
            combinedIssues.push({
              id: `js-${issue.id}`,
              source: 'js-auditor' as const,
              severity: issue.severity,
              code: issue.code,
              message: issue.message,
              wcagCriteria: issue.wcagCriteria ? [issue.wcagCriteria] : undefined,
              location: issue.location,
              suggestion: issue.suggestion,
              category: issue.category,
              element: issue.element,
              context: issue.context,
            });
            existingKeys.add(key);
            jsAddedCount++;
          } else {
            skippedJsIssues.push({
              code: issue.code,
              location: issue.location || '',
              matchedKey,
            });
            jsSkippedCount++;
          }
        }
        
        logger.info(`  JS issues added: ${jsAddedCount}`);
        logger.info(`  JS issues skipped (duplicates): ${jsSkippedCount}`);
        
        if (skippedJsIssues.length > 0) {
          logger.info(`  Skipped JS issues:`);
          skippedJsIssues.forEach(item => {
            logger.info(`    - ${item.code} @ ${item.location || 'N/A'} (matched: ${item.matchedKey})`);
          });
        }
        
        logger.info(`  After merge, combined has: ${combinedIssues.length} issues`);
        captureIssueSnapshot('2_AFTER_JS_AUDITOR', combinedIssues as unknown as Record<string, unknown>[], true);
      } catch (jsError) {
        logger.warn(`JS audit failed: ${jsError instanceof Error ? jsError.message : 'Unknown error'}`);
      }

      // Detect publisher profile and run profile-gated validators (e.g.
      // PRH UK metadata + spine). Profile detection itself is best-effort —
      // failures fall back to NO_PROFILE without breaking the audit. The
      // profile is attached to the audit result regardless of confidence,
      // but validators only run on `medium` or `high` confidence to avoid
      // false-positive PRH issues on incidental signal matches.
      // Defensive try/catch: detectPublisherProfile catches its own errors
      // internally, but we belt-and-braces it here so any unforeseen throw
      // (e.g. logger failure, weird buffer shape) cannot break the audit.
      let publisherProfile: PublisherProfile = NO_PROFILE;
      try {
        publisherProfile = await detectPublisherProfile(buffer);
        if (publisherProfile.publisher) {
          logger.info(
            `[Profile] Detected ${publisherProfile.publisher} (imprint=${publisherProfile.imprint}, confidence=${publisherProfile.confidence}, signals=${publisherProfile.signals.length})`,
          );
        }
      } catch (profileErr) {
        logger.warn(
          `[Profile] detection threw: ${profileErr instanceof Error ? profileErr.message : 'Unknown error'} — falling back to NO_PROFILE`,
        );
      }
      if (publisherProfile.publisher === 'PRH-UK' && publisherProfile.confidence !== 'low') {
        try {
          const prhIssues = await runPrhUkValidators(buffer, publisherProfile);
          logger.info(`[PRH] validators emitted ${prhIssues.length} issues`);
          for (const v of prhIssues) {
            combinedIssues.push({
              id: `prh-${this.issueCounter++}`,
              source: 'prh-uk',
              severity: v.severity,
              code: v.code,
              message: v.message,
              wcagCriteria: v.wcag.length > 0 ? v.wcag : undefined,
              location: v.location,
              suggestion: v.suggestion,
              category: 'publisher-profile',
            });
          }
        } catch (prhErr) {
          logger.warn(`PRH validators failed: ${prhErr instanceof Error ? prhErr.message : 'Unknown error'}`);
        }
      }

      captureIssueSnapshot('3_BEFORE_DEDUPLICATION', combinedIssues as unknown as Record<string, unknown>[], true);

      logger.info('\nFINAL DEDUPLICATION:');
      logger.info(`  Input count: ${combinedIssues.length}`);

      const seen = new Set<string>();
      const removedInDedup: Array<{code: string; source: string; location: string; key: string}> = [];
      
      const deduplicatedIssues = combinedIssues.filter(issue => {
        const key = `${issue.source}-${issue.code}-${issue.location || ''}-${issue.message}`;
        if (seen.has(key)) {
          removedInDedup.push({
            code: issue.code,
            source: issue.source,
            location: issue.location || '',
            key,
          });
          return false;
        }
        seen.add(key);
        return true;
      });

      if (removedInDedup.length > 0) {
        logger.info(`  Removed ${removedInDedup.length} duplicates:`);
        removedInDedup.forEach(item => {
          logger.info(`    - [${item.source}] ${item.code} @ ${item.location || 'N/A'}`);
        });
      } else {
        logger.info(`  No duplicates removed`);
      }
      logger.info(`  Output count: ${deduplicatedIssues.length}`);

      captureIssueSnapshot('4_AFTER_DEDUPLICATION', deduplicatedIssues as unknown as Record<string, unknown>[], true);

      compareSnapshots('1_AFTER_COMBINE_EPUBCHECK_ACE', '4_AFTER_DEDUPLICATION');

      // Attach per-instance dismissal metadata. An operator may have
      // dismissed specific issue instances on a previous run; because
      // `instanceKey` is content-derived, the same issue content
      // re-hashes to the same key and the dismissal carries through.
      // Dismissed issues are STILL returned — the FE renders them at
      // reduced opacity rather than hiding them. Best-effort: a lookup
      // failure must never break the audit.
      try {
        const matched = await attachDismissals(jobId, deduplicatedIssues);
        if (matched > 0) {
          logger.info(
            `[EPUB Audit] Attached dismissal metadata: ${matched}/${deduplicatedIssues.length} issue(s) carry an active dismissal`,
          );
        }
      } catch (dismissalErr) {
        logger.warn(
          `[EPUB Audit] Failed to attach dismissal metadata: ${dismissalErr instanceof Error ? dismissalErr.message : 'Unknown error'}`,
        );
      }

      logger.info('\n📊 AUDIT ISSUE FLOW SUMMARY:');
      logger.info(`  EPUBCheck+ACE combined: ${combinedIssues.length - (deduplicatedIssues.filter(i => i.source === 'js-auditor').length)}`);
      logger.info(`  JS Auditor added: ${deduplicatedIssues.filter(i => i.source === 'js-auditor').length}`);
      logger.info(`  After deduplication: ${deduplicatedIssues.length}`);
      logger.info(`  By Source: epubcheck=${deduplicatedIssues.filter(i => i.source === 'epubcheck').length}, ace=${deduplicatedIssues.filter(i => i.source === 'ace').length}, js-auditor=${deduplicatedIssues.filter(i => i.source === 'js-auditor').length}`);

      const scoreBreakdown = this.calculateScore(deduplicatedIssues);
      
      logger.info(`[EPUB Audit] Score calculation: ${JSON.stringify(scoreBreakdown)}`);
      logger.info(`[EPUB Audit] Issues by severity - critical: ${deduplicatedIssues.filter(i => i.severity === 'critical').length}, serious: ${deduplicatedIssues.filter(i => i.severity === 'serious').length}, moderate: ${deduplicatedIssues.filter(i => i.severity === 'moderate').length}, minor: ${deduplicatedIssues.filter(i => i.severity === 'minor').length}`);

      const summaryBySource = {
        epubcheck: {
          critical: deduplicatedIssues.filter(i => i.source === 'epubcheck' && i.severity === 'critical').length,
          serious: deduplicatedIssues.filter(i => i.source === 'epubcheck' && i.severity === 'serious').length,
          moderate: deduplicatedIssues.filter(i => i.source === 'epubcheck' && i.severity === 'moderate').length,
          minor: deduplicatedIssues.filter(i => i.source === 'epubcheck' && i.severity === 'minor').length,
          total: deduplicatedIssues.filter(i => i.source === 'epubcheck').length,
        },
        ace: {
          critical: deduplicatedIssues.filter(i => i.source === 'ace' && i.severity === 'critical').length,
          serious: deduplicatedIssues.filter(i => i.source === 'ace' && i.severity === 'serious').length,
          moderate: deduplicatedIssues.filter(i => i.source === 'ace' && i.severity === 'moderate').length,
          minor: deduplicatedIssues.filter(i => i.source === 'ace' && i.severity === 'minor').length,
          total: deduplicatedIssues.filter(i => i.source === 'ace').length,
        },
        'js-auditor': {
          critical: deduplicatedIssues.filter(i => i.source === 'js-auditor' && i.severity === 'critical').length,
          serious: deduplicatedIssues.filter(i => i.source === 'js-auditor' && i.severity === 'serious').length,
          moderate: deduplicatedIssues.filter(i => i.source === 'js-auditor' && i.severity === 'moderate').length,
          minor: deduplicatedIssues.filter(i => i.source === 'js-auditor' && i.severity === 'minor').length,
          total: deduplicatedIssues.filter(i => i.source === 'js-auditor').length,
          autoFixable: deduplicatedIssues.filter(i => i.source === 'js-auditor' && getFixType(i.code) === 'auto').length,
        },
        'prh-uk': {
          critical: deduplicatedIssues.filter(i => i.source === 'prh-uk' && i.severity === 'critical').length,
          serious: deduplicatedIssues.filter(i => i.source === 'prh-uk' && i.severity === 'serious').length,
          moderate: deduplicatedIssues.filter(i => i.source === 'prh-uk' && i.severity === 'moderate').length,
          minor: deduplicatedIssues.filter(i => i.source === 'prh-uk' && i.severity === 'minor').length,
          total: deduplicatedIssues.filter(i => i.source === 'prh-uk').length,
          autoFixable: deduplicatedIssues.filter(i => i.source === 'prh-uk' && getFixType(i.code) === 'auto').length,
        },
      };

      const classificationStats = {
        autoFixable: deduplicatedIssues.filter(i => getFixType(i.code) === 'auto').length,
        quickFixable: deduplicatedIssues.filter(i => getFixType(i.code) === 'quickfix').length,
        manualRequired: deduplicatedIssues.filter(i => getFixType(i.code) === 'manual').length,
      };

      logger.info(`\n📊 CLASSIFICATION STATS:`);
      logger.info(`  Auto-fixable: ${classificationStats.autoFixable}`);
      logger.info(`  Quick-fixable: ${classificationStats.quickFixable}`);
      logger.info(`  Manual required: ${classificationStats.manualRequired}`);

      // Calculate coverage
      const coverage = this.calculateCoverage(buffer);
      logger.info(`📊 Audit Coverage: ${coverage.filesScanned}/${coverage.totalFiles} files (${coverage.percentage}%)`);
      logger.info(`   Front Matter: ${coverage.fileCategories.frontMatter}, Chapters: ${coverage.fileCategories.chapters}, Back Matter: ${coverage.fileCategories.backMatter}`);

      // Read dc:title for downstream consumers (FE cover-alt template,
      // ACR generation). Best-effort — never block the audit on a
      // missing or malformed OPF.
      const bookTitle = this.readBookTitle(buffer);

      const result: EpubAuditResult = {
        jobId,
        fileName,
        epubVersion: epubCheckResult.epubVersion,
        isValid: epubCheckResult.isValid,
        // Never accessible when Ace didn't run: its checks are part of the verdict.
        isAccessible: aceRun.status === 'ran' && scoreBreakdown.score >= 70 && deduplicatedIssues.filter(i => i.severity === 'critical').length === 0,
        score: scoreBreakdown.score,
        scoreBreakdown,
        epubCheckResult,
        aceResult,
        aceRun: summariseAceRun(aceRun),
        scoreComplete: aceRun.status === 'ran',
        ...(aceRun.status === 'not-run' && { scoreIncompleteReason: `Ace not run (${aceRun.reason})` }),
        combinedIssues: deduplicatedIssues,
        summary: {
          critical: deduplicatedIssues.filter(i => i.severity === 'critical').length,
          serious: deduplicatedIssues.filter(i => i.severity === 'serious').length,
          moderate: deduplicatedIssues.filter(i => i.severity === 'moderate').length,
          minor: deduplicatedIssues.filter(i => i.severity === 'minor').length,
          total: deduplicatedIssues.length,
        },
        summaryBySource,
        classificationStats,
        accessibilityMetadata: aceResult?.metadata || null,
        publisherProfile,
        bookTitle,
        coverage,
        auditedAt: new Date(),
      };

      await this.storeResult(result);

      // Save audit result as artifact
      try {
        const job = await prisma.job.findUnique({
          where: { id: jobId },
          select: { input: true }
        });
        const fileId = (job?.input as Record<string, unknown>)?.fileId as string | undefined;
        
        const serializedResult = JSON.stringify(result);
        await artifactService.saveArtifact({
          jobId,
          fileId,
          type: 'audit_result',
          data: JSON.parse(serializedResult),
          size: serializedResult.length,
        });
        logger.info(`Saved audit artifact for job ${jobId}`);
      } catch (artifactError) {
        logger.warn(`Failed to save audit artifact: ${artifactError instanceof Error ? artifactError.message : 'Unknown'}`);
      }

      return result;
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  }

  private async runEpubCheck(epubPath: string): Promise<EpubCheckResult> {
    const outputPath = epubPath + '.json';

    logger.info(`Running EPUBCheck on: ${epubPath}`);
    logger.info(`EPUBCheck JAR path: ${this.epubCheckPath}`);

    const javaCommand = config.javaPath || 'java';

    try {
      await execFileAsync(javaCommand, ['-version']);
      logger.info('Java is available');
    } catch (javaError) {
      logger.warn(`Java not available, skipping EPUBCheck: ${javaError instanceof Error ? javaError.message : 'unknown error'}`);
      return {
        isValid: false,
        epubVersion: 'unknown',
        errors: [],
        warnings: [],
        fatalErrors: [{ severity: 'error', message: 'Java runtime not available for EPUBCheck' }],
      };
    }

    try {
      logger.info(`Executing: ${javaCommand} -jar ${this.epubCheckPath} ${epubPath} --json ${outputPath}`);
      await execFileAsync(
        javaCommand,
        ['-jar', this.epubCheckPath, epubPath, '--json', outputPath],
        { timeout: 60000 }
      );
      logger.info('EPUBCheck completed successfully');

      const outputContent = await fs.promises.readFile(outputPath, 'utf-8');
      const output = JSON.parse(outputContent);

      const parsed = this.parseMessages(output.messages || []);
      return {
        isValid: parsed.errors.length === 0 && parsed.fatalErrors.length === 0,
        epubVersion: output.publication?.ePubVersion || 'unknown',
        errors: parsed.errors,
        warnings: parsed.warnings,
        fatalErrors: parsed.fatalErrors,
      };
    } catch (error) {
      try {
        const outputContent = await fs.promises.readFile(outputPath, 'utf-8');
        const output = JSON.parse(outputContent);

        const parsed = this.parseMessages(output.messages || []);
        return {
          isValid: parsed.errors.length === 0 && parsed.fatalErrors.length === 0,
          epubVersion: output.publication?.ePubVersion || 'unknown',
          errors: parsed.errors,
          warnings: parsed.warnings,
          fatalErrors: parsed.fatalErrors,
        };
      } catch {
        logger.error('EPUBCheck failed', error instanceof Error ? error : undefined);
        return {
          isValid: false,
          epubVersion: 'unknown',
          errors: [],
          warnings: [],
          fatalErrors: [{ severity: 'error', message: 'EPUBCheck execution failed' }],
        };
      }
    }
  }

  private async runAce(epubPath: string, tempDir: string): Promise<AceResult> {
    const aceOutputDir = path.join(tempDir, 'ace-output');

    try {
      await execFileAsync(
        'npx',
        ['@daisy/ace', epubPath, '--outdir', aceOutputDir, '--force'],
        { 
          timeout: 120000,
          env: { ...process.env, ELECTRON_DISABLE_SANDBOX: '1' }
        }
      );

      const reportPath = path.join(aceOutputDir, 'report.json');
      const reportContent = await fs.promises.readFile(reportPath, 'utf-8');
      const report = JSON.parse(reportContent);

      const violations: AceViolation[] = [];
      for (const assertion of report.assertions || []) {
        for (const violation of assertion.assertions || []) {
          violations.push({
            rule: violation['@type'] || 'unknown',
            impact: this.mapAceImpact(violation.earl?.result?.outcome),
            description: violation.earl?.result?.description || violation.assertion || '',
            wcag: violation['dcterms:references'],
            location: assertion['earl:testSubject']?.url,
            html: violation.earl?.result?.pointer?.css,
          });
        }
      }

      const metadata = {
        conformsTo: report.data?.['dc:conformsTo'] || [],
        accessMode: report.data?.accessMode || [],
        accessibilityFeature: report.data?.accessibilityFeature || [],
        accessibilityHazard: report.data?.accessibilityHazard || [],
        accessibilitySummary: report.data?.accessibilitySummary,
      };

      return {
        score: this.calculateAceScore(violations),
        violations,
        metadata,
        outlines: {
          toc: report.outlines?.toc || [],
          headings: report.outlines?.headings || [],
        },
      };
    } catch (error) {
      logger.error('Ace audit failed', error instanceof Error ? error : undefined);
      throw error;
    }
  }

  private mapAceImpact(outcome: string): AceViolation['impact'] {
    switch (outcome) {
      case 'fail': return 'critical';
      case 'cantTell': return 'serious';
      case 'inapplicable': return 'minor';
      default: return 'moderate';
    }
  }

  private calculateAceScore(violations: AceViolation[]): number {
    let score = 100;
    for (const v of violations) {
      switch (v.impact) {
        case 'critical': score -= 15; break;
        case 'serious': score -= 8; break;
        case 'moderate': score -= 4; break;
        case 'minor': score -= 1; break;
      }
    }
    return Math.max(0, score);
  }

  private combineResults(
    epubCheck: EpubCheckResult,
    ace: AceResult | null = null
  ): AccessibilityIssue[] {
    const issues: AccessibilityIssue[] = [];

    logger.info('\nPARSING EPUBCHECK RESULTS:');
    const epubCheckErrors = [...epubCheck.fatalErrors, ...epubCheck.errors];
    logger.info(`  Fatal errors: ${epubCheck.fatalErrors.length}`);
    logger.info(`  Errors: ${epubCheck.errors.length}`);
    logger.info(`  Warnings: ${epubCheck.warnings.length}`);

    for (const error of epubCheckErrors) {
      issues.push(this.createIssue({
        source: 'epubcheck',
        severity: 'serious',
        code: error.code || 'EPUBCHECK-ERROR',
        message: error.message,
        location: error.location?.path,
      }));
    }

    for (const warning of epubCheck.warnings) {
      issues.push(this.createIssue({
        source: 'epubcheck',
        severity: 'moderate',
        code: warning.code || 'EPUBCHECK-WARN',
        message: warning.message,
        location: warning.location?.path,
      }));
    }

    logger.info(`  EPUBCheck issues added: ${issues.length}`);

    if (ace) {
      logger.info('\nPARSING ACE RESULTS:');
      logger.info(`  Raw violations count: ${ace.violations?.length || 0}`);
      
      const aceCodeCounts: Record<string, number> = {};
      
      for (const violation of ace.violations) {
        const code = violation.rule || 'ACE-UNKNOWN';
        aceCodeCounts[code] = (aceCodeCounts[code] || 0) + 1;
        
        issues.push(this.createIssue({
          source: 'ace',
          severity: violation.impact,
          code: code,
          message: violation.description,
          wcagCriteria: violation.wcag,
          location: violation.location,
        }));
      }
      
      logger.info(`  ACE issues added: ${ace.violations.length}`);
      logger.info(`  ACE issues by code: ${JSON.stringify(aceCodeCounts)}`);
    } else {
      logger.info('\nACE RESULTS: null (microservice not available or failed)');
    }

    logger.info(`\nTOTAL COMBINED ISSUES: ${issues.length}`);
    logger.info(`  EPUBCheck: ${issues.filter(i => i.source === 'epubcheck').length}`);
    logger.info(`  ACE: ${issues.filter(i => i.source === 'ace').length}`);

    return issues;
  }

  private createIssue(data: Omit<AccessibilityIssue, 'id'>): AccessibilityIssue {
    return {
      id: `issue-${++this.issueCounter}`,
      ...data,
    };
  }

  private calculateScore(issues: AccessibilityIssue[]): ScoreBreakdown {
    const weights = {
      critical: 15,
      serious: 8,
      moderate: 4,
      minor: 1,
    };

    const counts = {
      critical: issues.filter(i => i.severity === 'critical').length,
      serious: issues.filter(i => i.severity === 'serious').length,
      moderate: issues.filter(i => i.severity === 'moderate').length,
      minor: issues.filter(i => i.severity === 'minor').length,
    };

    const deductions = {
      critical: { count: counts.critical, points: counts.critical * weights.critical },
      serious: { count: counts.serious, points: counts.serious * weights.serious },
      moderate: { count: counts.moderate, points: counts.moderate * weights.moderate },
      minor: { count: counts.minor, points: counts.minor * weights.minor },
    };

    const totalDeduction =
      deductions.critical.points +
      deductions.serious.points +
      deductions.moderate.points +
      deductions.minor.points;

    return {
      score: Math.max(0, 100 - totalDeduction),
      formula: '100 - (critical × 15) - (serious × 8) - (moderate × 4) - (minor × 1)',
      weights,
      deductions,
      totalDeduction,
      maxScore: 100,
    };
  }

  private async storeResult(result: EpubAuditResult): Promise<void> {
    await prisma.job.update({
      where: { id: result.jobId },
      data: {
        output: JSON.parse(JSON.stringify(result)),
        status: 'COMPLETED',
        completedAt: new Date(),
      },
    });
  }

  async runAuditFromS3(fileKey: string, jobId: string, fileName: string): Promise<EpubAuditResult> {
    logger.info(`Fetching EPUB from S3: ${fileKey}`);
    const buffer = await s3Service.getFileBuffer(fileKey);
    return this.runAudit(buffer, jobId, fileName);
  }

  /**
   * Calculate audit coverage from EPUB buffer
   */
  private calculateCoverage(buffer: Buffer): {
    totalFiles: number;
    filesScanned: number;
    percentage: number;
    fileCategories: {
      frontMatter: number;
      chapters: number;
      backMatter: number;
    };
  } {
    try {
      const zip = new AdmZip(buffer);
      const entries = zip.getEntries();

      // Filter for content files (XHTML/HTML)
      const contentFiles = entries.filter(entry =>
        !entry.isDirectory &&
        entry.entryName.match(/\.(xhtml|html)$/i) &&
        !entry.entryName.includes('META-INF')
      );

      const fileCategories = this.categorizeFiles(contentFiles);

      const totalFiles = contentFiles.length;
      const filesScanned = contentFiles.length; // EPUBCheck/ACE scan all files
      const percentage = totalFiles === 0 ? 0 : Math.round((filesScanned / totalFiles) * 100);

      return {
        totalFiles,
        filesScanned,
        percentage,
        fileCategories
      };
    } catch (error) {
      logger.warn('Failed to calculate coverage, returning default', error);
      return {
        totalFiles: 0,
        filesScanned: 0,
        percentage: 0,
        fileCategories: { frontMatter: 0, chapters: 0, backMatter: 0 }
      };
    }
  }

  /**
   * Read the book's title (`<dc:title>`) from the EPUB's OPF.
   * Best-effort — returns `null` on any structural problem rather
   * than throwing, so a malformed OPF never breaks the audit flow.
   *
   * Resolution order:
   *   1. Read `META-INF/container.xml` to find the OPF rootfile path.
   *   2. Read that OPF; extract the first `<dc:title>…</dc:title>`.
   *   3. Trim whitespace; return null if empty after trim.
   *
   * The PRH-UK validator orchestrator does the same parsing inside
   * `run-validators.ts`; we deliberately duplicate the lightweight
   * regex parse here rather than depending on that module — the
   * audit service is upstream of profile detection, and a circular
   * import would be worse than a few lines of duplicated regex.
   */
  /**
   * Decode the named + numeric XML entities that legitimately appear
   * in `<dc:title>` values: `&amp;`, `&lt;`, `&gt;`, `&quot;`,
   * `&apos;`, and decimal/hex numeric refs (`&#8217;`, `&#x2019;`).
   * Doesn't handle the long tail of HTML named entities — those
   * aren't valid in OPF XML anyway. Idempotent; safe to call on
   * already-decoded strings.
   */
  private decodeXmlEntities(text: string): string {
    return text
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
      .replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      // `&amp;` must be last so a string like `&amp;amp;` decodes
      // to `&amp;` (one round-trip), not `&` (two).
      .replace(/&amp;/g, '&');
  }

  private readBookTitle(buffer: Buffer): string | null {
    try {
      const zip = new AdmZip(buffer);
      const containerEntry = zip.getEntry('META-INF/container.xml');
      if (!containerEntry) return null;
      const containerXml = containerEntry.getData().toString('utf-8');
      const m = containerXml.match(/rootfile[^>]+full-path\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
      const opfPath = m?.[1] ?? m?.[2];
      if (!opfPath) return null;
      const opfEntry = zip.getEntry(opfPath);
      if (!opfEntry) return null;
      const opfContent = opfEntry.getData().toString('utf-8');
      const titleMatch = opfContent.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i);
      if (!titleMatch) return null;
      // Decode XML entities BEFORE trimming so titles containing
      // `&amp;`, `&apos;`, `&#8217;` etc. surface as human-readable
      // text on the audit response. The FE templates the title into
      // alt strings like "Cover for [Book Title]." — entity-encoded
      // output ("Cover for A &amp; B.") would silently break the
      // intended cover-alt format.
      const decoded = this.decodeXmlEntities(titleMatch[1]).trim();
      return decoded.length === 0 ? null : decoded;
    } catch (err) {
      logger.warn(`[readBookTitle] failed: ${err instanceof Error ? err.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Categorize files by type (front matter, chapters, back matter)
   */
  private categorizeFiles(files: AdmZip.IZipEntry[]): {
    frontMatter: number;
    chapters: number;
    backMatter: number;
  } {
    let frontMatter = 0;
    let chapters = 0;
    let backMatter = 0;

    for (const file of files) {
      const name = file.entryName.toLowerCase();
      const basename = path.basename(name);

      // Front matter: cover, title page, copyright, TOC, etc.
      if (
        basename.includes('cover') ||
        basename.includes('toc') ||
        basename.includes('title') ||
        basename.includes('copyright') ||
        basename.startsWith('00_') ||
        basename.startsWith('front') ||
        name.includes('/front')
      ) {
        frontMatter++;
      }
      // Back matter: acknowledgments, appendix, glossary, etc.
      else if (
        basename.includes('ack') ||
        basename.includes('appendix') ||
        basename.includes('glossary') ||
        basename.includes('back') ||
        basename.includes('endnote') ||
        basename.includes('index') ||
        name.includes('/back')
      ) {
        backMatter++;
      }
      // Chapters (default)
      else {
        chapters++;
      }
    }

    return { frontMatter, chapters, backMatter };
  }
}

export const epubAuditService = new EpubAuditService();
export type { EpubAuditResult, AccessibilityIssue, AceResult, EpubCheckResult };
