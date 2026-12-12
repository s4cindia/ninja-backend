/**
 * 5b-3: the tenant's "Certifying organisation" (a11y:certifiedBy) and optional
 * certifier credential live in settings.aiRemediation, edited through the
 * ADMIN-only PATCH /tenant/config/ai-remediation. No default.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const db = vi.hoisted(() => ({ findUnique: vi.fn(), update: vi.fn() }));
vi.mock('../../../src/lib/prisma', () => ({ default: { tenant: { findUnique: db.findUnique, update: db.update } } }));
vi.mock('../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { tenantConfigController } from '../../../src/controllers/tenant-config.controller';
import { DEFAULT_AI_REMEDIATION_CONFIG } from '../../../src/services/pdf/ai-remediation-tenant-config.service';

async function patch(body: Record<string, unknown>) {
  const res = { json: vi.fn() } as unknown as Response;
  const next = vi.fn();
  const req = { body, user: { id: 'admin-1', tenantId: 'tenant-1', role: 'ADMIN' } } as unknown as Request;
  await tenantConfigController.updateAiRemediationConfig(req, res, next);
  return { res, next };
}
const saved = () => (db.update.mock.calls[0][0] as { data: { settings: { aiRemediation: Record<string, unknown> } } }).data.settings.aiRemediation;

describe('AI remediation config: certifying organisation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.findUnique.mockResolvedValue({ settings: { aiRemediation: { epubFromPdfDefault: true } } });
    db.update.mockResolvedValue({});
  });

  it('has no default: both are unset until an admin sets them', () => {
    expect(DEFAULT_AI_REMEDIATION_CONFIG.epubCertifyingOrganisation).toBeNull();
    expect(DEFAULT_AI_REMEDIATION_CONFIG.epubCertifierCredential).toBeNull();
  });

  it('stores the organisation and credential, trimmed, keeping the other settings', async () => {
    const { res, next } = await patch({ epubCertifyingOrganisation: '  Example Certifiers Ltd ', epubCertifierCredential: 'Cert #42' });
    expect(next).not.toHaveBeenCalled();
    expect(saved()).toEqual({ epubFromPdfDefault: true, epubCertifyingOrganisation: 'Example Certifiers Ltd', epubCertifierCredential: 'Cert #42' });
    expect(vi.mocked(res.json).mock.calls[0][0]).toMatchObject({ data: { epubCertifyingOrganisation: 'Example Certifiers Ltd' } });
  });

  it('stores the default EPUB publisher (PR E): no default, trimmed, blank clears it', async () => {
    expect(DEFAULT_AI_REMEDIATION_CONFIG.epubDefaultPublisher).toBeNull();
    await patch({ epubDefaultPublisher: '  Example Press ' });
    expect(saved()).toEqual({ epubFromPdfDefault: true, epubDefaultPublisher: 'Example Press' });
    db.update.mockClear();
    await patch({ epubDefaultPublisher: ' ' });
    expect(saved()).toMatchObject({ epubDefaultPublisher: null });
  });

  it('clears them with a blank value or null', async () => {
    await patch({ epubCertifyingOrganisation: '   ', epubCertifierCredential: null });
    expect(saved()).toMatchObject({ epubCertifyingOrganisation: null, epubCertifierCredential: null });
  });

  it('rejects an over-long value', async () => {
    const { next } = await patch({ epubCertifyingOrganisation: 'x'.repeat(201) });
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(db.update).not.toHaveBeenCalled();
  });
});
