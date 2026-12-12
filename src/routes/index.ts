import { Router } from "express";
import { config } from "../config";
import authRoutes from "./auth.routes";
import usersRoutes from "./users.routes";
import productsRoutes from "./products.routes";
import jobsRoutes from "./jobs.routes";
import teamReviewRoutes from "./team-review.routes";
import filesRoutes from "./files.routes";
import aiRoutes from "./ai.routes";
import pdfRoutes from "./pdf.routes";
import accessibilityRoutes from "./accessibility.routes";
import complianceRoutes from "./compliance.routes";
import dashboardRoutes from "./dashboard.routes";
import acrRoutes from "./acr.routes";
import confidenceRoutes from "./confidence.routes";
import verificationRoutes from "./verification.routes";
import exportsRoutes from "./exports.routes";
import altTextRoutes from "./alt-text.routes";
import epubRoutes from "./epub.routes";
import feedbackRoutes from "./feedback.routes";
import feedbackAttachmentRoutes from "./feedback-attachment.routes";
import configRoutes from "./config.routes";
import tenantConfigRoutes from "./tenant-config.routes";
import prhRemediationRoutes from "./prh-remediation.routes";
import issuesRoutes from "./issues.routes";
import sseRoutes from "./sse.routes";
import uploadRoutes from "./upload.routes";
import comparisonRoutes from "./comparison.routes";
import batchRoutes from "./batch.routes";
import pdfBatchRoutes from "./pdf-batch.routes";
import citationRoutes from "../services/citation/citation.routes";
import citationManagementRoutes from "./citation-management.routes";
import pdfRemediationRoutes from "./pdf-remediation.routes";
import pdfFiguresRoutes from "./pdf-figures.routes";
import remediationSessionRoutes from "./remediation-session.routes";
import hitlRoutes from "./workflow/hitl.routes";
import workflowRoutes from "./workflow.routes";
import metricsRoutes from "./metrics.routes";
import documentRoutes from "./document.routes";
import validatorRoutes from "./validator.routes";
import styleRoutes from "./style.routes";
import notificationRoutes from "./notification.routes";
import integrityRoutes from "./integrity.routes";
import plagiarismRoutes from "./plagiarism.routes";
import pdfAiAnalysisRoutes from "./pdf-ai-analysis.routes";
import pdfAutoModeRoutes from "./pdf-auto-mode.routes";
import pdfStructureTagsRoutes from "./pdf-structure-tags.routes";
import pacReportRoutes from "./pac-report.routes";
import acrobatReportRoutes from "./acrobat-report.routes";
import certificationRoutes from "./certification.routes";
import epubGenerationRoutes from "./epub-generation.routes";
import epubReleaseRoutes from "./epub-release.routes";
import epubPublicationRoutes from "./epub-publication.routes";
import zonesRoutes from "./zones.routes";
import zoneExtractorRoutes from "./zone-extractor.routes";
import calibrationRoutes from "./calibration.routes";
import zoneCorrectionRoutes from "./zone-correction.routes";
import annotationReportRoutes from "./annotation-report.routes";
import trainingRoutes from "./training.routes";
import mlMetricsRoutes from "./ml-metrics.routes";
import adminCorpusRoutes from "./admin/corpus.routes";
import adminUsersRoutes from "./admin/users.routes";
import adminTeamsRoutes from "./admin/teams.routes";
import adminJobsRoutes from "./admin/jobs.routes";
import adminComparisonStudyRoutes from "./admin/comparison-study.routes";
import adminReportsRoutes from "./admin/reports.routes";

const router = Router();

router.get("/", (req, res) => {
  res.json({
    name: "Ninja Platform API",
    version: config.version,
    endpoints: {
      health: "GET /health",
      auth: {
        register: "POST /api/v1/auth/register",
        login: "POST /api/v1/auth/login",
        logout: "POST /api/v1/auth/logout",
        refresh: "POST /api/v1/auth/refresh",
        me: "GET /api/v1/auth/me",
      },
      users: {
        list: "GET /api/v1/users",
        get: "GET /api/v1/users/:id",
        update: "PATCH /api/v1/users/:id",
        delete: "DELETE /api/v1/users/:id",
      },
      products: {
        list: "GET /api/v1/products",
        create: "POST /api/v1/products",
        get: "GET /api/v1/products/:id",
        update: "PATCH /api/v1/products/:id",
        delete: "DELETE /api/v1/products/:id",
        jobs: "GET /api/v1/products/:id/jobs",
        vpats: "GET /api/v1/products/:id/vpats",
      },
      jobs: {
        list: "GET /api/v1/jobs",
        create: "POST /api/v1/jobs",
        get: "GET /api/v1/jobs/:id",
        status: "GET /api/v1/jobs/:id/status",
        cancel: "DELETE /api/v1/jobs/:id",
        results: "GET /api/v1/jobs/:id/results",
      },
      files: {
        upload: "POST /api/v1/files/upload",
        get: "GET /api/v1/files/:id",
        download: "GET /api/v1/files/:id/download",
        delete: "DELETE /api/v1/files/:id",
      },
      zones: {
        list: "GET /api/v1/zones?fileId=:fileId&pages=1,2,3",
        create: "POST /api/v1/zones",
        update: "PATCH /api/v1/zones/:id",
        updateTableStructure: "POST /api/v1/zones/:id/table-structure",
      },
      ai: {
        health: "GET /api/v1/ai/health",
        test: "POST /api/v1/ai/test",
      },
    },
  });
});

router.use("/auth", authRoutes);
router.use("/users", usersRoutes);
router.use("/products", productsRoutes);
router.use("/jobs", jobsRoutes);
router.use("/files", filesRoutes);
router.use("/ai", aiRoutes);
router.use("/pdf", pdfRoutes);
router.use("/accessibility", accessibilityRoutes);
router.use("/compliance", complianceRoutes);
router.use("/dashboard", dashboardRoutes);
router.use("/acr", acrRoutes);
router.use("/confidence", confidenceRoutes);
router.use("/verification", verificationRoutes);
router.use("/exports", exportsRoutes);
router.use("/alt-text", altTextRoutes);
router.use("/epub", epubRoutes);
router.use("/feedback", feedbackRoutes);
router.use("/feedback", feedbackAttachmentRoutes);
router.use("/config", configRoutes);
router.use("/tenant/config", tenantConfigRoutes);
router.use("/jobs", prhRemediationRoutes);
router.use("/jobs", issuesRoutes);
router.use("/jobs", teamReviewRoutes);
router.use("/sse", sseRoutes);
router.use("/uploads", uploadRoutes);
router.use("/jobs/:jobId/comparison", comparisonRoutes);
router.use("/batch", batchRoutes);
router.use("/pdf-batches", pdfBatchRoutes);
router.use("/citation", citationRoutes);
router.use("/citation-management", citationManagementRoutes);
router.use("/pdf", pdfRemediationRoutes);
router.use("/pdf", pdfFiguresRoutes);
router.use("/pdf", remediationSessionRoutes);
router.use("/workflows", workflowRoutes);
router.use("/workflow/hitl", hitlRoutes);
router.use("/metrics", metricsRoutes);
router.use("/document", documentRoutes);
router.use("/validator", validatorRoutes);
router.use("/style", styleRoutes);
router.use("/notifications", notificationRoutes);
router.use("/integrity", integrityRoutes);
router.use("/plagiarism", plagiarismRoutes);
router.use("/pdf", pdfAiAnalysisRoutes);
router.use("/pdf", pdfAutoModeRoutes);
router.use("/pdf", pdfStructureTagsRoutes);
router.use("/pdf", pacReportRoutes);
router.use("/pdf", acrobatReportRoutes);
router.use("/pdf", certificationRoutes);
router.use("/pdf", epubGenerationRoutes);
router.use("/pdf", epubReleaseRoutes);
router.use("/pdf", epubPublicationRoutes);
router.use("/zones", zonesRoutes);
router.use("/zone-extractor", zoneExtractorRoutes);
router.use("/calibration", calibrationRoutes);
router.use("/calibration", zoneCorrectionRoutes);
router.use("/calibration", annotationReportRoutes);
router.use("/training", trainingRoutes);
router.use("/ml-metrics", mlMetricsRoutes);
router.use("/admin", adminCorpusRoutes);
router.use("/admin", adminUsersRoutes);
router.use("/admin", adminTeamsRoutes);
router.use("/admin", adminJobsRoutes);
router.use("/admin", adminComparisonStudyRoutes);
router.use("/admin", adminReportsRoutes);

export default router;
