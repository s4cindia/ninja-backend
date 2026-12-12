/**
 * Which authorization middleware the Figures-review routes actually run.
 * GET is read-only (a certification reviewer may just be looking), so it
 * allows the job owner's Team Leader/Viewer via authorizeJobForReview; PUT
 * mutates the PDF and must stay owner/ADMIN-only (authorizeJob) -- same
 * split every other pdf-*.routes.ts file in this codebase already uses.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Router } from 'express';

vi.mock('../../../src/controllers/pdf-figures.controller', () => ({
  pdfFiguresController: new Proxy({}, { get: () => () => undefined }),
}));

import { authorizeJob, authorizeJobForReview } from '../../../src/middleware/authorize-job.middleware';
import pdfFiguresRoutes from '../../../src/routes/pdf-figures.routes';

interface Layer { route?: { path: string; methods: Record<string, boolean>; stack: { handle: unknown }[] } }

function authFor(router: Router, method: string, path: string): unknown {
  const layer = (router.stack as unknown as Layer[]).find(
    (l) => l.route?.path === path && l.route.methods[method],
  );
  if (!layer?.route) throw new Error(`no ${method.toUpperCase()} ${path}`);
  const handles = layer.route.stack.map((s) => s.handle);
  const found = [authorizeJob, authorizeJobForReview].filter((m) => handles.includes(m));
  expect(found).toHaveLength(1);
  return found[0];
}

describe('Figures review route authorization', () => {
  it('GET /:jobId/figures allows the job owner\'s Team Leader/Viewer (read-only)', () => {
    expect(authFor(pdfFiguresRoutes, 'get', '/:jobId/figures')).toBe(authorizeJobForReview);
  });

  it('PUT /:jobId/figures/:ref/alt stays owner/ADMIN only (it mutates the PDF)', () => {
    expect(authFor(pdfFiguresRoutes, 'put', '/:jobId/figures/:ref/alt')).toBe(authorizeJob);
  });

  it('PUT /:jobId/figures/:ref/short-alt is owner/ADMIN only, like the alt edit (PR J)', () => {
    expect(authFor(pdfFiguresRoutes, 'put', '/:jobId/figures/:ref/short-alt')).toBe(authorizeJob);
  });
});
