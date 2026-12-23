// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import type { DeploymentPlan } from '@ignite/api';
import { ApiError } from '@ignite/api/client';
import {
  promotionApplyFailureIsStale,
  promotionEntryAddresses,
  promotionApplyRequest,
  promotionNameValid,
  promotionPreviewRequest,
  promotionRenameError,
} from '../PromoteWorkflowDialog';

const plan = {
  schemaVersion: 1,
  contracts: [],
  steps: [],
  chains: [],
  signers: {},
} as DeploymentPlan;

describe('workflow promotion request builders', () => {
  it('validates workflow names with the shared wire pattern', () => {
    expect(promotionNameValid('release-1')).toBe(true);
    expect(promotionNameValid('Release 1')).toBe(false);
  });

  it('builds preview and apply requests for a draft', () => {
    expect(promotionPreviewRequest({ kind: 'repo', repoPathOrUrl: '/repo', name: 'release' }, { plan })).toEqual({
      mode: 'preview',
      target: { kind: 'repo', repoPathOrUrl: '/repo', name: 'release' },
      plan,
    });
    expect(
      promotionApplyRequest({ kind: 'repo', repoPathOrUrl: '/repo', name: 'release' }, { plan }, 'preview-1', {
        hooks: ['chronicles'],
        overwrite: true,
        tagChoiceBySourceId: { token: 'v1' },
      })
    ).toEqual({
      mode: 'apply',
      previewId: 'preview-1',
      target: { kind: 'repo', repoPathOrUrl: '/repo', name: 'release' },
      plan,
      hooks: ['chronicles'],
      overwrite: true,
      tagChoiceBySourceId: { token: 'v1' },
    });
  });

  it('adds adoption only for a run promotion', () => {
    expect(
      promotionApplyRequest(
        { kind: 'repo', repoPathOrUrl: '/repo', name: 'release' },
        { runId: 'run-1' },
        'preview-1',
        { hooks: [], adopt: true }
      )
    ).toMatchObject({ runId: 'run-1', adoptRunIds: ['run-1'] });
  });

  it('exposes the exact repo target addresses for conflict disclosure', () => {
    expect(promotionEntryAddresses({ name: 'owner', address: '0x1111111111111111111111111111111111111111', perChain: { '10': '0x2222222222222222222222222222222222222222' } })).toEqual([
      { chainId: 'global', address: '0x1111111111111111111111111111111111111111' },
      { chainId: '10', address: '0x2222222222222222222222222222222222222222' },
    ]);
  });

  it('builds a local promotion target', () => {
    expect(promotionPreviewRequest({ kind: 'local', name: 'release' }, { plan })).toMatchObject({
      target: { kind: 'local', name: 'release' },
    });
  });
});

describe('promotion rename validation', () => {
  const referenced = [
    { name: 'owner', targetEntry: { name: 'owner', address: '0x1111111111111111111111111111111111111111' as const } },
    { name: 'treasury', targetEntry: { name: 'treasury', address: '0x2222222222222222222222222222222222222222' as const } },
    { name: 'fresh' },
  ];

  // Review item: copy-under-new-name had no client-side check, so empty,
  // invalid and colliding names all round-tripped as 422s.
  it('rejects empty and malformed names', () => {
    expect(promotionRenameError('owner', '', referenced, {})).toMatch(/Enter a name/);
    expect(promotionRenameError('owner', 'Bad Name', referenced, {})).toMatch(/lowercase/);
    expect(promotionRenameError('owner', '-lead', referenced, {})).toMatch(/lowercase/);
  });

  it('rejects names that collide with the repo book or another copy', () => {
    expect(promotionRenameError('owner', 'treasury', referenced, {})).toMatch(/repo book already has/);
    expect(promotionRenameError('owner', 'fresh', referenced, {})).toMatch(/already being copied/);
    expect(
      promotionRenameError('owner', 'owner-2', referenced, {
        treasury: { action: 'copy-under-new-name', name: 'owner-2' },
      })
    ).toMatch(/Another entry/);
  });

  it('accepts a free, valid name', () => {
    expect(promotionRenameError('owner', 'owner-2', referenced, {})).toBeUndefined();
  });
  // Every 409 used to be read as a stale preview, which refreshed the preview
  // and dropped the list of files a failed rollback left modified.
  it('treats only stale-preview conflicts as stale', () => {
    const error = (status: 409 | 500, code: string) =>
      new ApiError('failed', status, { statusCode: status, error: 'x', code, message: 'failed' });
    expect(promotionApplyFailureIsStale(error(409, 'PROMOTION_PREVIEW_STALE'))).toBe(true);
    expect(promotionApplyFailureIsStale(error(409, 'PROMOTION_BOOK_CONFLICT'))).toBe(true);
    expect(promotionApplyFailureIsStale(error(409, 'PROMOTION_ROLLBACK_INCOMPLETE'))).toBe(false);
    expect(promotionApplyFailureIsStale(error(500, 'PROMOTION_ROLLBACK_INCOMPLETE'))).toBe(false);
    expect(promotionApplyFailureIsStale(new Error('x'))).toBe(false);
  });
});
