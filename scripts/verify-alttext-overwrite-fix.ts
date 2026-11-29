// Local, DB-free verification of the alt-text-overwrite fix (2026-11-29):
// analyzeAltTextImprovement used to always auto-apply an AI "improvement"
// over whatever alt text already existed, under Full Auto Mode -- real
// incident, confirmed via measure.py's source_alt_lost: ~100 of T3's
// (Whiting_186772) 311 existing alt texts were lost this way.
//
// Runs the REAL image extraction + REAL suggestion-generation dispatch +
// REAL setAltText apply path against a source PDF directly from
// QC_CORPUS_DIR -- no Job row, no Prisma, no staging upload -- same
// DB-free-forensic spirit as verify-farrar-fixes.ts, scoped to exactly the
// alt-text subsystem this fix touches (not a full Auto Mode simulation).
// Targets every image with real existing alt text directly (a synthetic
// ALT-TEXT-QUALITY issue per image) rather than going through
// pdfAltTextValidator's own AI-judged flagging first, which is sparse and
// would make this an inconsistent test of the fix itself. Makes one real
// Gemini call per tested image (analyzeAltTextImprovement) -- real cost,
// but far less than a full corpus run through every suggestion type.
//
// Usage: npx tsx scripts/verify-alttext-overwrite-fix.ts <T2> [maxFigures]
//   where <T2> is a corpus id from QC_CORPUS_DIR/manifest.json, and
//   maxFigures optionally caps how many existing-alt images get tested
//   (bounds cost/time on a large title; every image left out keeps its
//   alt text untouched, so it can't register as "lost" either way).
// Writes <id>.alttext-verify.output.pdf under QC_CORPUS_DIR/verify-alttext-fix/
// and runs measure.py against it, printing source_alt_lost (must be 0 to pass).

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { aiAnalysisService } from '../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../src/services/pdf/ai-analysis.service';
import { pdfModifierService, isGenericOrPlaceholderAlt } from '../src/services/pdf/pdf-modifier.service';
import { pdfComprehensiveParserService } from '../src/services/pdf/pdf-comprehensive-parser.service';
import { imageExtractorService } from '../src/services/pdf/image-extractor.service';
import type { ImageInfo } from '../src/services/pdf/image-extractor.service';
import type { AuditIssue } from '../src/services/audit/base-audit.service';

const CONFIG: AiRemediationConfig = {
  tableFixMode: 'apply-to-pdf',
  altTextMode: 'apply-to-pdf',
  listMode: 'auto-resolve-decorative',
  languageMode: 'apply-to-pdf',
  colorContrastMode: 'guidance-only',
  linkTextMode: 'guidance-only',
  formFieldMode: 'guidance-only',
  bookmarkMode: 'guidance-only',
  confidenceThreshold: 0.75,
  autoApplyHighConfidence: false,
};

async function main() {
  const id = process.argv[2];
  const maxFigures = process.argv[3] ? parseInt(process.argv[3], 10) : Infinity;
  if (!id) {
    console.error('Usage: npx tsx scripts/verify-alttext-overwrite-fix.ts <corpus-id> [maxFigures]');
    process.exit(1);
  }
  const corpusDir = process.env.QC_CORPUS_DIR;
  if (!corpusDir) {
    console.error('QC_CORPUS_DIR not set');
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(corpusDir, 'manifest.json'), 'utf-8'));
  const entry = manifest[id];
  if (!entry) {
    console.error(`Unknown corpus id "${id}" -- not in manifest.json`);
    process.exit(1);
  }
  const sourcePath = path.join(corpusDir, entry.file);
  const bytes = fs.readFileSync(sourcePath);
  console.log(`[${id}] (${entry.axis}) loaded ${bytes.length} bytes`);

  // 1. Real parse + real image extraction (real existing alt text, real
  // base64, real ids -- the exact shape dispatchIssue/setAltText expect).
  console.log(`[${id}] parsing + extracting images...`);
  const parsed = await pdfComprehensiveParserService.parseBuffer(bytes, entry.file);
  const imageById = new Map<string, ImageInfo>();
  if (parsed.parsedPdf) {
    const docImages = await imageExtractorService.extractImages(parsed.parsedPdf, { includeBase64: true });
    for (const page of docImages.pages) {
      for (const img of page.images) imageById.set(img.id, img);
    }
  }
  console.log(`[${id}] ${imageById.size} images extracted`);

  // 2. Build a synthetic ALT-TEXT-QUALITY issue for every image carrying
  // REAL, non-generic existing alt text -- this IS the risk set
  // source_alt_lost measures, and going straight at it (rather than
  // waiting for pdfAltTextValidator's own AI-judged flagging, which is
  // sparse and would make this a weak, inconsistent test) exercises
  // analyzeAltTextImprovement directly against real documents' real
  // existing alt. Capped (maxFigures) only to bound real Gemini cost/time
  // for a large corpus title -- every image left out already has its
  // alt text untouched by construction, so it trivially can't be "lost".
  const existingAltImages = Array.from(imageById.values()).filter(
    (img) => img.altText && !isGenericOrPlaceholderAlt(img.altText)
  );
  const sample = existingAltImages.slice(0, maxFigures);
  console.log(`[${id}] ${existingAltImages.length} images have real existing alt text; testing ${sample.length}`);
  const altIssues: AuditIssue[] = sample.map((img, i) => ({
    id: `verify-alttext-${i}`,
    source: 'pdf-alttext',
    severity: 'moderate',
    code: 'ALT-TEXT-QUALITY',
    message: `Image on page ${img.pageNumber} has alt text quality issues`,
    category: 'alt-text',
    element: img.id,
    pageNumber: img.pageNumber,
  } as unknown as AuditIssue));

  // 3. Real dispatch -- real analyzeAltTextImprovement calls.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = aiAnalysisService as any;
  const doc = await pdfModifierService.loadPDF(bytes);
  let applied = 0;
  let declinedExisting = 0;
  let guidanceOnly = 0;
  for (const issue of altIssues) {
    if (!issue.element) continue;
    const result = await svc.dispatchIssue(issue, parsed, CONFIG, imageById, new Map(), new Map());
    if (!result) continue;
    if (result.applyMode !== 'apply-to-pdf' || !result.value) {
      guidanceOnly++;
      continue;
    }
    const allowReplaceExisting =
      result.suggestionType === 'alt-text-improvement' || result.suggestionType === 'alt-text-strip-prefix';
    const mod = await pdfModifierService.setAltText(doc, issue.element, result.value, { allowReplaceExisting });
    if (mod.success) {
      applied++;
    } else {
      declinedExisting++;
      console.log(`  [${id}] declined (existing alt preserved): ${issue.element} -- ${mod.error}`);
    }
  }
  console.log(`[${id}] dispatch results: applied=${applied}, declinedByBackstop=${declinedExisting}, guidanceOnly=${guidanceOnly}`);

  // 4. Save and measure.
  const outDir = path.dirname(sourcePath);
  const outputPath = path.join(outDir, `..`, `verify-alttext-fix`, `${id}.alttext-verify.output.pdf`);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const savedBuffer = await pdfModifierService.savePDF(doc);
  fs.writeFileSync(outputPath, savedBuffer);
  console.log(`[${id}] saved ${outputPath}`);

  const jsonPath = path.join(path.dirname(outputPath), `${id}.alttext-verify.measured.json`);
  const pythonBin = process.env.QC_PYTHON || 'python';
  const measurePy = path.join(__dirname, 'qc-regression', 'measure.py');
  const res = spawnSync(pythonBin, [measurePy, '--source', sourcePath, '--output', outputPath, '--json', jsonPath], {
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    console.error(`[${id}] measure.py failed with exit code ${res.status}`);
    process.exit(1);
  }
  const measured = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
  const sourceAltLost = measured.metrics?.source_alt_lost;
  const sourceAltTexts = measured.metrics?.source_alt_texts;
  console.log(`\n[${id}] source_alt_texts=${sourceAltTexts}, source_alt_lost=${sourceAltLost}`);
  console.log(sourceAltLost === 0 ? `[${id}] PASS` : `[${id}] FAIL -- ${sourceAltLost} existing alt text(s) lost`);
  process.exit(sourceAltLost === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
