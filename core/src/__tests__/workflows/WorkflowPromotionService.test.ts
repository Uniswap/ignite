import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentPlan, RunRecord, WorkflowDocument } from '@ignite/api';
import { WorkflowPromotionService, type WorkflowPromotionServiceDeps } from '../../workflows/WorkflowPromotionService.js';

const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const HASH = 'c'.repeat(64);

describe('WorkflowPromotionService', () => {
  let files: Map<string, string>;
  let writes: Array<{ path: string; contents: string }>;

  beforeEach(() => { files = new Map(); writes = []; });

  it('previews unique/ambiguous/no-tag pins, dirty state, per-source errors, and collision without writing', async () => {
    files.set('ignite/workflows/release.json', '{}');
    const inspectSource = vi.fn(async (repo: string) => {
      if (repo === '/one') return { origin: 'https://example.test/one.git', commit: SHA, tags: ['v1.0.0'], branch: 'main', dirty: true };
      if (repo === '/two') return { origin: 'https://example.test/two.git', commit: SHA, tags: ['stable', 'v2.0.0'], branch: 'main', dirty: false };
      if (repo === '/three') return { origin: 'https://example.test/three.git', commit: SHA, tags: [], branch: null, dirty: false };
      throw Object.assign(new Error('origin remote is required'), { code: 'PROMOTION_ORIGIN_REQUIRED' });
    });
    const service = makeService({ inspectSource });
    const result = await service.promote({ mode: 'preview', target: { repoPathOrUrl: '/target', name: 'release' }, plan: plan() }, 'p1');
    expect(result).toMatchObject({ mode: 'preview', previewId: expect.any(String), nameCollision: true, sources: [
      { sourceId: 'one', origin: 'https://example.test/one', commit: SHA, tagChoices: ['v1.0.0'], dirty: true },
      { sourceId: 'two', origin: 'https://example.test/two', commit: SHA, tagChoices: ['stable', 'v2.0.0'], dirty: false },
      { sourceId: 'three', origin: 'https://example.test/three', commit: SHA, tagChoices: [], dirty: false },
      { sourceId: 'four', origin: '', commit: '', tagChoices: [], dirty: false, error: 'origin remote is required' },
    ] });
    expect(writes).toEqual([]);
  });

  it('re-derives on apply and rejects a moved HEAD or origin since preview', async () => {
    let current = { origin: 'https://example.test/one.git', commit: SHA, tags: ['v1.0.0'], branch: 'main', dirty: false };
    const service = makeService({ inspectSource: async () => current });
    const preview = await service.promote({ mode: 'preview', target: { repoPathOrUrl: '/target', name: 'release' }, plan: oneSourcePlan() }, 'p1');
    current = { ...current, commit: SHA2 };
    await expect(service.promote({ mode: 'apply', previewId: preview.previewId!, target: { repoPathOrUrl: '/target', name: 'release' }, plan: oneSourcePlan(), hooks: [] }, 'p1'))
      .rejects.toMatchObject({ code: 'PROMOTION_PREVIEW_STALE', statusCode: 409 });
    expect(writes).toEqual([]);
  });

  it('applies chosen pins, preserves pre-pinned sources, strips signers, computes plugins, uses frozen run hashes, and adopts idempotently under one lock', async () => {
    const run = promotedRun();
    let lockCalls = 0;
    const withWorkflowWriteLock: WorkflowPromotionServiceDeps['withWorkflowWriteLock'] = async (_repo, fn) => {
      lockCalls += 1;
      return fn({ readFile: async (file) => files.get(file) ?? null, writeFile: async (file, contents) => { files.set(file, contents); writes.push({ path: file, contents }); }, restoreFile: async (file, contents) => { if (contents === null) files.delete(file); else files.set(file, contents); } });
    };
    const service = makeService({
      inspectSource: async () => ({ origin: 'https://example.test/unpinned.git', commit: SHA, tags: ['stable', 'v2.0.0'], branch: 'main', dirty: false }),
      withWorkflowWriteLock,
      getRun: async (_profile, id) => id === run.id ? run : undefined,
      getRequiredPlugin: async (id) => ({ id, version: `1-${id}`, ...(id === 'hook' ? { source: { kind: 'git' as const, url: 'https://example.test/hook.git', commit: SHA, track: { mode: 'commit' as const } } } : {}) }),
      renderRunArtifact: async (_profile, id) => ({ runId: id }),
    });
    const preview = await service.promote({ mode: 'preview', target: { repoPathOrUrl: '/target', name: 'release' }, runId: run.id }, 'p1');
    const applied = await service.promote({
      mode: 'apply', previewId: preview.previewId!, target: { repoPathOrUrl: '/target', name: 'release' }, runId: run.id,
      tagChoiceBySourceId: { unpinned: 'v2.0.0' }, hooks: ['hook'], adoptRunIds: [run.id, run.id],
    }, 'p1');

    expect(applied).toMatchObject({ mode: 'apply', workflow: { name: 'release', valid: true } });
    expect(lockCalls).toBe(1);
    const document = JSON.parse(files.get('ignite/workflows/release.json')!) as WorkflowDocument;
    const pinnedSource = document.sources[0];
    const pinnedContract = run.plan.contracts[0];
    if (pinnedSource.origin === 'contract-type' || pinnedContract.origin === 'contract-type') throw new Error('test fixture must use repo sources');
    expect(pinnedSource.repo).toEqual(pinnedContract.pin);
    expect(document.sources[1]).toMatchObject({ repo: { url: 'https://example.test/unpinned', commit: SHA, ref: 'v2.0.0', refKind: 'tag' }, artifactHash: HASH });
    expect(document.steps.every((step) => !('signerOverride' in step))).toBe(true);
    expect(document).not.toHaveProperty('signers');
    expect(document).not.toHaveProperty('defaultChains');
    expect(document.outputs.hooks).toEqual(['hook']);
    expect(document.requiredPlugins.map((plugin) => plugin.id).sort()).toEqual(['foundry', 'hook', 'strategy'].sort());
    expect(document.requiredPlugins.find((plugin) => plugin.id === 'hook')?.source).toMatchObject({ kind: 'git', url: 'https://example.test/hook.git' });
    expect(writes.filter((entry) => entry.path === `ignite/deployments/release/${run.id}.json`)).toHaveLength(1);
  });

  it('requires overwrite for a colliding apply and carries a fresh draft freeze hash when available', async () => {
    files.set('ignite/workflows/release.json', '{"old":true}');
    const service = makeService({ freezeInputs: async () => ({ one: { abi: [], creationBytecode: '0x', compiler: { pluginId: 'foundry', version: '1', settingsHash: HASH }, artifactHash: HASH, repoDirty: false } }) });
    const request = { mode: 'preview' as const, target: { repoPathOrUrl: '/target', name: 'release' }, plan: oneSourcePlan() };
    const preview = await service.promote(request, 'p1');
    const apply = { mode: 'apply' as const, previewId: preview.previewId, target: request.target, plan: request.plan, hooks: [] };
    await expect(service.promote(apply, 'p1')).rejects.toMatchObject({ code: 'WORKFLOW_NAME_CONFLICT', statusCode: 409 });
    await expect(service.promote({ ...apply, overwrite: true }, 'p1')).resolves.toMatchObject({ mode: 'apply' });
    const source = (JSON.parse(files.get('ignite/workflows/release.json')!) as WorkflowDocument).sources[0];
    if (source.origin === 'contract-type') throw new Error('test fixture must use a repo source');
    expect(source.artifactHash).toBe(HASH);
  });

  it('renders and revalidates every adoption before the first workflow write', async () => {
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const getRun = vi.fn(async (_profile: string, id: string) => ({ id }) as RunRecord);
    const service = makeService({
      getRun,
      renderRunArtifact: async (_profile, id) => {
        if (id === ids[1]) throw new Error('artifact missing');
        return { runId: id };
      },
    });
    const preview = await service.promote({ mode: 'preview', target: { repoPathOrUrl: '/target', name: 'release' }, plan: oneSourcePlan() }, 'p1');
    await expect(service.promote({ mode: 'apply', previewId: preview.previewId, target: { repoPathOrUrl: '/target', name: 'release' }, plan: oneSourcePlan(), hooks: [], adoptRunIds: ids }, 'p1')).rejects.toThrow('artifact missing');
    expect(writes).toEqual([]);
    expect(getRun).toHaveBeenCalledWith('p1', ids[1]);
  });

  it('promotes contract-type sources without inspecting git and pins their required plugin', async () => {
    const plan: DeploymentPlan = { schemaVersion: 1, chains: [1], signers: {}, contracts: [{ id: 'proxy', origin: 'contract-type', contractName: 'Proxy', pluginId: 'proxy-plugin', artifactKey: 'proxy', versionLabel: '1.2.3', contentHash: 'a'.repeat(64) }], steps: [{ id: 'deploy-proxy', kind: 'deploy', contractId: 'proxy' }] };
    const inspectSource = vi.fn();
    const service = makeService({ inspectSource, getRequiredPlugin: async (id) => ({ id, version: id === 'proxy-plugin' ? '1.2.3' : '1' }) });
    const preview = await service.promote({ mode: 'preview', target: { repoPathOrUrl: '/target', name: 'proxy' }, plan }, 'p1');
    await service.promote({ mode: 'apply', previewId: preview.previewId, target: { repoPathOrUrl: '/target', name: 'proxy' }, plan, hooks: [] }, 'p1');
    const document = JSON.parse(files.get('ignite/workflows/proxy.json')!) as WorkflowDocument;
    expect(inspectSource).not.toHaveBeenCalled();
    expect(document.sources[0]).toMatchObject({ origin: 'contract-type', pluginId: 'proxy-plugin', contentHash: 'a'.repeat(64) });
    expect(document.requiredPlugins).toContainEqual({ id: 'proxy-plugin', version: '1.2.3' });
  });

  it('copies a local workflow into a repository through the promotion preview and apply flow', async () => {
    const localDocument: WorkflowDocument = {
      schemaVersion: 1,
      sources: [{ id: 'contract', repo: { url: 'https://example.test/repo.git', commit: SHA }, frameworkId: 'foundry', sourcePath: 'src/Contract.sol', contractName: 'Contract', artifactPath: 'out/Contract.json' }],
      steps: [{ id: 'deploy', kind: 'deploy', contractId: 'contract' }],
      requiredPlugins: [{ id: 'foundry', version: '1' }],
      outputs: { hooks: [] },
    };
    const localWorkflows = {
      read: async (_profile: string, name: string) => {
        if (name !== 'local-release') throw Object.assign(new Error('missing'), { code: 'WORKFLOW_NOT_FOUND' });
        return { document: localDocument, raw: JSON.stringify(localDocument), docHash: HASH };
      },
      write: async () => HASH,
    };
    const service = makeService({ localWorkflows });
    const target = { kind: 'repo' as const, repoPathOrUrl: '/target', name: 'release' };
    const preview = await service.promote({ mode: 'preview', target, source: { kind: 'local', name: 'local-release' } }, 'p1');
    await service.promote({ mode: 'apply', previewId: preview.previewId, target, source: { kind: 'local', name: 'local-release' }, hooks: [] }, 'p1');
    expect(JSON.parse(files.get('ignite/workflows/release.json')!)).toEqual(localDocument);
  });

  it('rejects a local source promotion when its document changes or the profile changes after preview', async () => {
    const localDocument: WorkflowDocument = {
      schemaVersion: 1,
      sources: [{ id: 'contract', repo: { url: 'https://example.test/repo.git', commit: SHA }, frameworkId: 'foundry', sourcePath: 'src/Contract.sol', contractName: 'Contract', artifactPath: 'out/Contract.json' }],
      steps: [{ id: 'deploy', kind: 'deploy', contractId: 'contract' }],
      requiredPlugins: [{ id: 'foundry', version: '1' }],
      outputs: { hooks: [] },
    };
    let docHash = HASH;
    const service = makeService({
      localWorkflows: {
        read: async () => ({ document: localDocument, raw: JSON.stringify(localDocument), docHash }),
        write: async () => HASH,
      },
    });
    const target = { kind: 'repo' as const, repoPathOrUrl: '/target', name: 'release' };
    const preview = await service.promote({ mode: 'preview', target, source: { kind: 'local', name: 'local-release' } }, 'p1');
    docHash = 'd'.repeat(64);
    await expect(service.promote({ mode: 'apply', previewId: preview.previewId, target, source: { kind: 'local', name: 'local-release' }, hooks: [] }, 'p1')).rejects.toMatchObject({ code: 'PROMOTION_PREVIEW_STALE', statusCode: 409 });

    const secondPreview = await service.promote({ mode: 'preview', target, source: { kind: 'local', name: 'local-release' } }, 'p1');
    await expect(service.promote({ mode: 'apply', previewId: secondPreview.previewId, target, source: { kind: 'local', name: 'local-release' }, hooks: [] }, 'p2')).rejects.toMatchObject({ code: 'PROMOTION_PREVIEW_STALE', statusCode: 409 });
    expect(writes).toEqual([]);
  });

  it('mints opaque source ids, remaps every contract reference, skips pinned inspection, and warns for local-only commits', async () => {
    const inspectSource = vi.fn();
    const source = { repoPathOrUrl: 'https://example.test/repo.git', frameworkId: 'foundry', sourcePath: 'src/C.sol', contractName: 'C', artifactPath: 'out/C.json' };
    const promoted: DeploymentPlan = {
      schemaVersion: 1,
      chains: [1],
      signers: {},
      contracts: [
        { id: 'legacy-first', ...source, pin: { url: source.repoPathOrUrl, commit: SHA, ref: 'v1', refKind: 'tag' as const } },
        { id: 'legacy-second', ...source, pin: { url: source.repoPathOrUrl, commit: SHA2, ref: 'v2', refKind: 'tag' as const } },
      ],
      steps: [
        { id: 'first', kind: 'deploy', contractId: 'legacy-first', args: { initializer: { $encode: { contractId: 'legacy-first', fn: 'initialize()' } } } },
        { id: 'second', kind: 'deploy', contractId: 'legacy-second', args: { nested: [{ $encode: { contractId: 'legacy-second', fn: 'initialize()' } }] } },
      ],
    };
    const service = makeService({
      inspectSource,
      getVersionRecord: async (_url, commit) => commit === SHA2 ? { url: source.repoPathOrUrl, commit, localFallback: true, createdAt: '2026-07-18T00:00:00.000Z', lastUsedAt: '2026-07-18T00:00:00.000Z' } : undefined,
    });
    const target = { repoPathOrUrl: '/target', name: 'opaque-ids' };
    const preview = await service.promote({ mode: 'preview', target, plan: promoted }, 'p1');
    const applied = await service.promote({ mode: 'apply', previewId: preview.previewId, target, plan: promoted, hooks: [] }, 'p1');
    const raw = files.get('ignite/workflows/opaque-ids.json')!;
    const document = JSON.parse(raw) as WorkflowDocument;

    expect(document.sources.map((entry) => entry.id)).toEqual(['c-1', 'c-2']);
    expect(document.steps).toMatchObject([
      { contractId: 'c-1', args: { initializer: { $encode: { contractId: 'c-1' } } } },
      { contractId: 'c-2', args: { nested: [{ $encode: { contractId: 'c-2' } }] } },
    ]);
    expect(raw).not.toContain('legacy-first');
    expect(raw).not.toContain('legacy-second');
    expect(inspectSource).not.toHaveBeenCalled();
    expect(applied).toMatchObject({ mode: 'apply', warnings: ['The commit for C is not on the remote and teammates cannot install it.'] });
  });

  it('copies referenced book entries and blocks conflicting promotion until the pointer is rewritten', async () => {
    const localAddress = '0x1111111111111111111111111111111111111111' as const;
    const repoAddress = '0x2222222222222222222222222222222222222222' as const;
    files.set('ignite/addressbook.json', `${JSON.stringify({ schemaVersion: 1, entries: [{ name: 'owner', address: repoAddress }] }, null, 2)}\n`);
    const pointerPlan = oneSourcePlan();
    pointerPlan.steps[0] = {
      id: 'deploy',
      kind: 'deploy',
      contractId: 'one',
      args: { owner: { $book: { name: 'owner' } } },
    };
    const service = makeService({
      contextualBook: async () => ({
        source: 'local',
        sourceKey: 'local',
        bookHash: 'e'.repeat(64),
        file: {
          schemaVersion: 1,
          entries: [{ name: 'owner', address: localAddress }],
        },
      }),
    });
    const target = { repoPathOrUrl: '/target', name: 'book-pointers' };
    const preview = await service.promote({ mode: 'preview', target, plan: pointerPlan }, 'p1');
    expect(preview.referencedEntries).toEqual([
      expect.objectContaining({
        name: 'owner',
        resolutions: { '1': localAddress },
        targetEntry: { name: 'owner', address: repoAddress },
        conflict: true,
      }),
    ]);
    const apply = {
      mode: 'apply' as const,
      previewId: preview.previewId,
      target,
      plan: pointerPlan,
      hooks: [],
    };
    await expect(service.promote(apply, 'p1')).rejects.toMatchObject({
      code: 'PROMOTION_BOOK_CHOICE_REQUIRED',
    });
    await service.promote(
      {
        ...apply,
        bookChoices: {
          owner: { action: 'copy-under-new-name', name: 'owner-2' },
        },
      },
      'p1'
    );

    const book = JSON.parse(files.get('ignite/addressbook.json')!) as {
      entries: Array<{ name: string; address: string }>;
    };
    expect(book.entries).toContainEqual({
      name: 'owner-2',
      address: localAddress,
    });
    const document = JSON.parse(files.get('ignite/workflows/book-pointers.json')!) as WorkflowDocument;
    expect(document.steps[0]).toMatchObject({
      args: { owner: { $book: { name: 'owner-2' } } },
    });
  });

  it('fences promotion book writes with the preview hash before writing the workflow', async () => {
    const pointerPlan = oneSourcePlan();
    pointerPlan.steps[0] = {
      id: 'deploy',
      kind: 'deploy',
      contractId: 'one',
      args: { owner: { $book: { name: 'owner' } } },
    };
    const service = makeService({
      contextualBook: async () => ({
        source: 'local',
        sourceKey: 'local',
        bookHash: 'e'.repeat(64),
        file: {
          schemaVersion: 1,
          entries: [
            {
              name: 'owner',
              address: '0x1111111111111111111111111111111111111111',
            },
          ],
        },
      }),
    });
    const target = { repoPathOrUrl: '/target', name: 'book-cas' };
    const preview = await service.promote({ mode: 'preview', target, plan: pointerPlan }, 'p1');
    files.set('ignite/addressbook.json', `${JSON.stringify({ schemaVersion: 1, entries: [{ name: 'other', address: '0x2222222222222222222222222222222222222222' }] })}\n`);

    await expect(
      service.promote(
        {
          mode: 'apply',
          previewId: preview.previewId,
          target,
          plan: pointerPlan,
          hooks: [],
        },
        'p1'
      )
    ).rejects.toMatchObject({
      code: 'PROMOTION_BOOK_CONFLICT',
      statusCode: 409,
    });
    expect(files.has('ignite/workflows/book-cas.json')).toBe(false);
  });

  it('keeps masked run literals and previews pointer behavior per chain', async () => {
    const pointerAddress = '0x1111111111111111111111111111111111111111' as const; const maskedAddress = '0x3333333333333333333333333333333333333333' as const;
    const run = promotedRun(); run.plan.chains = [1, 10, 137];
    run.bookPlan = globalThis.structuredClone(run.plan);
    run.bookPlan.steps = [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owner: { $book: { name: 'owner' } } }, argsPerChain: { '137': { owner: maskedAddress } } }];
    run.plan.steps = [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: {}, argsPerChain: { '1': { owner: pointerAddress }, '10': { owner: pointerAddress }, '137': { owner: maskedAddress } } }];
    run.bookResolutions = { '1': [{ stepId: 'deploy-pinned', argPath: 'args.owner', entry: 'owner', address: pointerAddress, source: 'local', bookHash: HASH }], '10': [{ stepId: 'deploy-pinned', argPath: 'args.owner', entry: 'owner', address: pointerAddress, source: 'local', bookHash: HASH }] };
    const service = makeService({ getRun: async () => run }); const target = { repoPathOrUrl: '/target', name: 'masked-run' };
    const preview = await service.promote({ mode: 'preview', target, runId: run.id }, 'p1');
    expect(preview.referencedEntries[0]?.promotedUses).toEqual([{ stepId: 'deploy-pinned', argPath: 'args.owner', chains: { '1': { behavior: 'pointer', address: pointerAddress }, '10': { behavior: 'pointer', address: pointerAddress }, '137': { behavior: 'kept-literal', address: maskedAddress } } }]);
    await service.promote({ mode: 'apply', previewId: preview.previewId, target, runId: run.id, hooks: [] }, 'p1');
    const document = JSON.parse(files.get('ignite/workflows/masked-run.json')!) as WorkflowDocument;
    expect(document.steps[0]).toMatchObject({ args: { owner: { $book: { name: 'owner' } } }, argsPerChain: { '137': { owner: maskedAddress } } });
  });

  it('copies fully masked and unselected pointer entries instead of leaving them dangling', async () => {
    const pointerPlan = oneSourcePlan(); pointerPlan.chains = [1];
    pointerPlan.steps[0] = { id: 'deploy', kind: 'deploy', contractId: 'one', args: { owner: { $book: { name: 'owner' } } }, argsPerChain: { '1': { owner: '0x2222222222222222222222222222222222222222' }, '10': { owner: { $book: { name: 'owner' } } } } };
    const service = makeService({ contextualBook: async () => ({ source: 'local', sourceKey: 'local', bookHash: HASH, file: { schemaVersion: 1, entries: [{ name: 'owner', perChain: { '10': '0x1010101010101010101010101010101010101010' } }] } }) });
    const target = { repoPathOrUrl: '/target', name: 'masked-draft' }; const preview = await service.promote({ mode: 'preview', target, plan: pointerPlan }, 'p1');
    expect(preview.referencedEntries).toEqual([expect.objectContaining({ name: 'owner', resolutions: {} })]);
    await service.promote({ mode: 'apply', previewId: preview.previewId, target, plan: pointerPlan, hooks: [] }, 'p1');
    expect(JSON.parse(files.get('ignite/addressbook.json')!)).toMatchObject({ entries: [{ name: 'owner', perChain: { '10': '0x1010101010101010101010101010101010101010' } }] });
  });

  it('rehydrates array provenance paths without creating bracket-named properties', async () => {
    const owner = '0x1111111111111111111111111111111111111111' as const; const run = promotedRun(); run.plan.chains = [1, 10];
    run.bookPlan = globalThis.structuredClone(run.plan);
    run.bookPlan.steps = [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owners: [] }, argsPerChain: { '1': { owners: [{ $book: { name: 'owner' } }] }, '10': { owners: [{ $book: { name: 'owner' } }] } } }];
    run.plan.steps = [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owners: [] }, argsPerChain: { '1': { owners: [owner] }, '10': { owners: [owner] } } }];
    run.bookResolutions = { '1': [{ stepId: 'deploy-pinned', argPath: 'args.owners[0]', entry: 'owner', address: owner, source: 'local', bookHash: HASH }], '10': [{ stepId: 'deploy-pinned', argPath: 'args.owners[0]', entry: 'owner', address: owner, source: 'local', bookHash: HASH }] };
    const service = makeService({ getRun: async () => run }); const target = { repoPathOrUrl: '/target', name: 'array-run' }; const preview = await service.promote({ mode: 'preview', target, runId: run.id }, 'p1');
    await service.promote({ mode: 'apply', previewId: preview.previewId, target, runId: run.id, hooks: [] }, 'p1');
    const raw = files.get('ignite/workflows/array-run.json')!; expect(raw).not.toContain('owners[0]');
    expect((JSON.parse(raw) as WorkflowDocument).steps[0]).toMatchObject({ argsPerChain: { '1': { owners: [{ $book: { name: 'owner' } }] }, '10': { owners: [{ $book: { name: 'owner' } }] } } });
  });

  it('restores a frozen book call target to a book target when promoting a run', async () => {
    const owner = '0x1111111111111111111111111111111111111111' as const; const run = promotedRun(); run.plan.chains = [1, 10];
    run.bookPlan = globalThis.structuredClone(run.plan);
    run.bookPlan.steps = [{ id: 'call-book', kind: 'call', target: { kind: 'book', name: 'safe' }, signature: 'pause()' }];
    run.plan.steps = [{ id: 'call-book', kind: 'call', target: { kind: 'address', address: owner }, targetPerChain: { '1': { kind: 'address', address: owner }, '10': { kind: 'address', address: owner } }, signature: 'pause()' }];
    run.bookResolutions = { '1': [{ stepId: 'call-book', argPath: 'target', entry: 'safe', address: owner, source: 'local', bookHash: HASH }], '10': [{ stepId: 'call-book', argPath: 'target', entry: 'safe', address: owner, source: 'local', bookHash: HASH }] };
    const service = makeService({ getRun: async () => run }); const target = { repoPathOrUrl: '/target', name: 'book-target-run' };
    const preview = await service.promote({ mode: 'preview', target, runId: run.id }, 'p1');
    expect(preview.referencedEntries).toEqual([expect.objectContaining({ name: 'safe', entry: { name: 'safe', perChain: { '1': owner, '10': owner } }, promotedUses: [{ stepId: 'call-book', argPath: 'target', chains: { '1': { behavior: 'pointer', address: owner }, '10': { behavior: 'pointer', address: owner } } }] })]);
    await service.promote({ mode: 'apply', previewId: preview.previewId, target, runId: run.id, hooks: [] }, 'p1');
    const step = (JSON.parse(files.get('ignite/workflows/book-target-run.json')!) as WorkflowDocument).steps[0]!;
    expect(step).toMatchObject({ kind: 'call', target: { kind: 'book', name: 'safe' } });
    expect(step).not.toHaveProperty('targetPerChain');
    expect(step).not.toHaveProperty('args.target');
    expect(JSON.parse(files.get('ignite/addressbook.json')!)).toMatchObject({ entries: [{ name: 'safe', perChain: { '1': owner, '10': owner } }] });
  });

  it('keeps a masked chain literal when a run froze a per-chain book target', async () => {
    const owner = '0x1111111111111111111111111111111111111111' as const; const other = '0x3333333333333333333333333333333333333333' as const;
    const run = promotedRun(); run.plan.chains = [1, 10];
    run.bookPlan = globalThis.structuredClone(run.plan);
    run.bookPlan.steps = [{ id: 'call-book', kind: 'call', target: { kind: 'address', address: other }, targetPerChain: { '10': { kind: 'book', name: 'safe' } }, signature: 'pause()' }];
    run.plan.steps = [{ id: 'call-book', kind: 'call', target: { kind: 'address', address: other }, targetPerChain: { '10': { kind: 'address', address: owner } }, signature: 'pause()' }];
    run.bookResolutions = { '10': [{ stepId: 'call-book', argPath: 'target', entry: 'safe', address: owner, source: 'local', bookHash: HASH }] };
    const service = makeService({ getRun: async () => run }); const target = { repoPathOrUrl: '/target', name: 'book-target-chain' };
    const preview = await service.promote({ mode: 'preview', target, runId: run.id }, 'p1');
    expect(preview.referencedEntries[0]?.promotedUses).toEqual([{ stepId: 'call-book', argPath: 'target', chains: { '1': { behavior: 'kept-literal', address: other }, '10': { behavior: 'pointer', address: owner } } }]);
    await service.promote({ mode: 'apply', previewId: preview.previewId, target, runId: run.id, hooks: [] }, 'p1');
    const step = (JSON.parse(files.get('ignite/workflows/book-target-chain.json')!) as WorkflowDocument).steps[0]!;
    expect(step).toMatchObject({ target: { kind: 'address', address: other }, targetPerChain: { '10': { kind: 'book', name: 'safe' } } });
  });

  it('copies the entry behind a draft book call target and applies a rename to the target name', async () => {
    const localAddress = '0x1111111111111111111111111111111111111111' as const; const repoAddress = '0x2222222222222222222222222222222222222222' as const;
    files.set('ignite/addressbook.json', `${JSON.stringify({ schemaVersion: 1, entries: [{ name: 'safe', address: repoAddress }] }, null, 2)}\n`);
    const pointerPlan = oneSourcePlan(); pointerPlan.chains = [1, 10];
    pointerPlan.steps = [{ id: 'call-book', kind: 'call', target: { kind: 'book', name: 'safe' }, targetPerChain: { '10': { kind: 'book', name: 'safe' } }, signature: 'pause()' }];
    const service = makeService({ contextualBook: async () => ({ source: 'local', sourceKey: 'local', bookHash: HASH, file: { schemaVersion: 1, entries: [{ name: 'safe', address: localAddress }] } }) });
    const target = { repoPathOrUrl: '/target', name: 'book-target-draft' };
    const preview = await service.promote({ mode: 'preview', target, plan: pointerPlan }, 'p1');
    expect(preview.referencedEntries).toEqual([expect.objectContaining({ name: 'safe', resolutions: { '1': localAddress, '10': localAddress }, conflict: true })]);
    await service.promote({ mode: 'apply', previewId: preview.previewId, target, plan: pointerPlan, hooks: [], bookChoices: { safe: { action: 'copy-under-new-name', name: 'safe-2' } } }, 'p1');
    expect(JSON.parse(files.get('ignite/addressbook.json')!).entries).toContainEqual({ name: 'safe-2', address: localAddress });
    expect((JSON.parse(files.get('ignite/workflows/book-target-draft.json')!) as WorkflowDocument).steps[0]).toMatchObject({ target: { kind: 'book', name: 'safe-2' }, targetPerChain: { '10': { kind: 'book', name: 'safe-2' } } });
  });

  it('rejects a draft whose book call target names a missing entry', async () => {
    const pointerPlan = oneSourcePlan(); pointerPlan.steps = [{ id: 'call-book', kind: 'call', target: { kind: 'book', name: 'gone' }, signature: 'pause()' }];
    const service = makeService({ contextualBook: async () => ({ source: 'local', sourceKey: 'local', bookHash: HASH, file: { schemaVersion: 1, entries: [] } }) });
    await expect(service.promote({ mode: 'preview', target: { repoPathOrUrl: '/target', name: 'gone' }, plan: pointerPlan }, 'p1')).rejects.toMatchObject({ code: 'PROMOTION_BOOK_ENTRY_MISSING' });
  });

  it('restores the target book if a later workflow write fails', async () => {
    const priorBook = `${JSON.stringify({ schemaVersion: 1, entries: [{ name: 'existing', address: '0x2222222222222222222222222222222222222222' }] }, null, 2)}\n`; files.set('ignite/addressbook.json', priorBook);
    const pointerPlan = oneSourcePlan(); pointerPlan.steps[0] = { id: 'deploy', kind: 'deploy', contractId: 'one', args: { owner: { $book: { name: 'owner' } } } };
    const service = makeService({ contextualBook: async () => ({ source: 'local', sourceKey: 'local', bookHash: HASH, file: { schemaVersion: 1, entries: [{ name: 'owner', address: '0x1111111111111111111111111111111111111111' }] } }), withWorkflowWriteLock: async (_repo, fn) => fn({ readFile: async (file) => files.get(file) ?? null, writeFile: async (file, contents) => { if (file.startsWith('ignite/workflows/')) throw new Error('workflow write failed'); files.set(file, contents); }, restoreFile: async (file, contents) => { if (contents === null) files.delete(file); else files.set(file, contents); } }) });
    const target = { repoPathOrUrl: '/target', name: 'rollback' }; const preview = await service.promote({ mode: 'preview', target, plan: pointerPlan }, 'p1');
    await expect(service.promote({ mode: 'apply', previewId: preview.previewId, target, plan: pointerPlan, hooks: [] }, 'p1')).rejects.toThrow('workflow write failed');
    expect(files.get('ignite/addressbook.json')).toBe(priorBook);
  });

  // Review item: plan-based promotion of a repo-workflow draft resolved
  // pointers against the local book, so a same-named local entry's address
  // was copied into the target repo.
  it('resolves a repo-workflow draft against that workflow\'s repo book, not the local one', async () => {
    const localAddress = '0x1111111111111111111111111111111111111111' as const;
    const sourceRepoAddress = '0x3333333333333333333333333333333333333333' as const;
    const pointerPlan = oneSourcePlan();
    pointerPlan.steps[0] = { id: 'deploy', kind: 'deploy', contractId: 'one', args: { owner: { $book: { name: 'owner' } } } };
    const contextualBook = vi.fn(async (_profile: string, workflow?: { repoPathOrUrl: string }) => workflow
      ? { source: 'repo' as const, sourceKey: `repo:${workflow.repoPathOrUrl}`, bookHash: 'd'.repeat(64), file: { schemaVersion: 1 as const, entries: [{ name: 'owner', address: sourceRepoAddress }] } }
      : { source: 'local' as const, sourceKey: 'local', bookHash: 'e'.repeat(64), file: { schemaVersion: 1 as const, entries: [{ name: 'owner', address: localAddress }] } });
    const service = makeService({ contextualBook });
    const target = { repoPathOrUrl: '/target', name: 'from-draft' };
    const preview = await service.promote({ mode: 'preview', target, plan: pointerPlan, workflow: { repoPathOrUrl: '/source-repo' } }, 'p1');
    expect(contextualBook).toHaveBeenCalledWith('p1', { repoPathOrUrl: '/source-repo' });
    expect(preview.referencedEntries).toEqual([expect.objectContaining({ name: 'owner', resolutions: { '1': sourceRepoAddress }, source: 'repo' })]);
    await service.promote({ mode: 'apply', previewId: preview.previewId, target, plan: pointerPlan, workflow: { repoPathOrUrl: '/source-repo' }, hooks: [] }, 'p1');
    const book = JSON.parse(files.get('ignite/addressbook.json')!) as { entries: Array<{ name: string; address: string }> };
    expect(book.entries).toEqual([{ name: 'owner', address: sourceRepoAddress }]);
  });

  it('uses the local book for a local-workflow draft', async () => {
    const pointerPlan = oneSourcePlan();
    pointerPlan.steps[0] = { id: 'deploy', kind: 'deploy', contractId: 'one', args: { owner: { $book: { name: 'owner' } } } };
    const contextualBook = vi.fn(async () => ({ source: 'local' as const, sourceKey: 'local', bookHash: 'e'.repeat(64), file: { schemaVersion: 1 as const, entries: [{ name: 'owner', address: '0x1111111111111111111111111111111111111111' as const }] } }));
    const service = makeService({ contextualBook });
    await service.promote({ mode: 'preview', target: { repoPathOrUrl: '/target', name: 'x' }, plan: pointerPlan, workflow: { repoPathOrUrl: '\0local-workflows', local: true } }, 'p1');
    expect(contextualBook).toHaveBeenCalledWith('p1', undefined);
  });

  // Review item: promotion wrote the target book without the shared schema
  // parse, so an over-cap book landed on disk and every later read rejected it.
  it('rejects a promotion that would push the target book past the entry cap, writing nothing', async () => {
    const full = Array.from({ length: 512 }, (_, index) => ({ name: `entry-${index}`, address: '0x2222222222222222222222222222222222222222' }));
    const priorBook = `${JSON.stringify({ schemaVersion: 1, entries: full }, null, 2)}\n`;
    files.set('ignite/addressbook.json', priorBook);
    const pointerPlan = oneSourcePlan();
    pointerPlan.steps[0] = { id: 'deploy', kind: 'deploy', contractId: 'one', args: { owner: { $book: { name: 'owner' } } } };
    const service = makeService({ contextualBook: async () => ({ source: 'local', sourceKey: 'local', bookHash: HASH, file: { schemaVersion: 1, entries: [{ name: 'owner', address: '0x1111111111111111111111111111111111111111' }] } }) });
    const target = { repoPathOrUrl: '/target', name: 'capped' };
    const preview = await service.promote({ mode: 'preview', target, plan: pointerPlan }, 'p1');
    await expect(service.promote({ mode: 'apply', previewId: preview.previewId, target, plan: pointerPlan, hooks: [] }, 'p1')).rejects.toMatchObject({ code: 'PROMOTION_TARGET_BOOK_INVALID', statusCode: 422 });
    expect(files.get('ignite/addressbook.json')).toBe(priorBook);
    expect(files.has('ignite/workflows/capped.json')).toBe(false);
  });

  // Review item: rollback ran its restores unguarded, so one failed restore
  // left the others applied.
  it('attempts every restore and reports the files it could not restore', async () => {
    const priorBook = `${JSON.stringify({ schemaVersion: 1, entries: [] }, null, 2)}\n`;
    files.set('ignite/addressbook.json', priorBook);
    const pointerPlan = oneSourcePlan();
    pointerPlan.steps[0] = { id: 'deploy', kind: 'deploy', contractId: 'one', args: { owner: { $book: { name: 'owner' } } } };
    const run = promotedRun();
    const restored: string[] = [];
    const service = makeService({
      contextualBook: async () => ({ source: 'local', sourceKey: 'local', bookHash: HASH, file: { schemaVersion: 1, entries: [{ name: 'owner', address: '0x1111111111111111111111111111111111111111' }] } }),
      getRun: async (_profile, id) => (id === run.id ? run : undefined),
      withWorkflowWriteLock: async (_repo, fn) => fn({
        readFile: async (file) => files.get(file) ?? null,
        writeFile: async (file, contents) => { if (file.startsWith('ignite/deployments/')) throw new Error('artifact write failed'); files.set(file, contents); },
        restoreFile: async (file, contents) => {
          restored.push(file);
          if (file.startsWith('ignite/workflows/')) throw new Error('restore failed');
          if (contents === null) files.delete(file); else files.set(file, contents);
        },
      }),
    });
    const target = { repoPathOrUrl: '/target', name: 'partial' };
    const preview = await service.promote({ mode: 'preview', target, plan: pointerPlan }, 'p1');
    await expect(service.promote({ mode: 'apply', previewId: preview.previewId, target, plan: pointerPlan, hooks: [], adoptRunIds: [run.id] }, 'p1'))
      .rejects.toMatchObject({ code: 'PROMOTION_ROLLBACK_INCOMPLETE', statusCode: 500, message: expect.stringMatching(/artifact write failed[\s\S]*ignite\/workflows\/partial\.json/) });
    expect(restored).toEqual(['ignite/workflows/partial.json', 'ignite/addressbook.json']);
    expect(files.get('ignite/addressbook.json')).toBe(priorBook);
  });

  // A run on some chains used to copy a global entry when every run chain
  // resolved the same address, so the copy resolved on chains it never had.
  it('copies a run-referenced entry per chain even when it was per chain in the source book', async () => {
    const a = '0x1111111111111111111111111111111111111111' as const;
    const run = bookRun([1], [{ id: 'call', kind: 'call', target: { kind: 'book', name: 'gov' }, signature: 'pause()' }], [{ id: 'call', kind: 'call', target: { kind: 'address', address: a }, targetPerChain: { '1': { kind: 'address', address: a } }, signature: 'pause()' }], { '1': [res('call', 'target', 'gov', a)] });
    const { preview, document, book } = await promoteRun(run, 'single-chain');
    expect(preview.referencedEntries[0]?.entry).toEqual({ name: 'gov', perChain: { '1': a } });
    expect(book.entries).toEqual([{ name: 'gov', perChain: { '1': a } }]);
    expect(document.steps[0]).toMatchObject({ target: { kind: 'book', name: 'gov' } });
  });

  it('keeps a global literal next to per-chain pointer overrides', async () => {
    const a = '0x1111111111111111111111111111111111111111' as const; const b = '0x2222222222222222222222222222222222222222' as const; const c = '0x3333333333333333333333333333333333333333' as const;
    const run = bookRun([1, 10, 137],
      [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owner: c }, argsPerChain: { '1': { owner: { $book: { name: 'gov' } } }, '10': { owner: { $book: { name: 'gov' } } } } }],
      [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owner: c }, argsPerChain: { '1': { owner: a }, '10': { owner: b } } }],
      { '1': [res('deploy-pinned', 'args.owner', 'gov', a)], '10': [res('deploy-pinned', 'args.owner', 'gov', b)] });
    const { preview, document } = await promoteRun(run, 'global-literal');
    expect(preview.referencedEntries[0]?.promotedUses?.[0]?.chains['137']).toEqual({ behavior: 'kept-literal', address: c });
    expect(document.steps[0]).toEqual(expect.objectContaining({ args: { owner: c }, argsPerChain: { '1': { owner: { $book: { name: 'gov' } } }, '10': { owner: { $book: { name: 'gov' } } } } }));
  });

  it('keeps the other arguments of a per-chain override that holds a pointer', async () => {
    const a = '0x1111111111111111111111111111111111111111' as const; const c = '0x3333333333333333333333333333333333333333' as const;
    const run = bookRun([1, 10],
      [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owner: c, fee: '3' }, argsPerChain: { '1': { owner: { $book: { name: 'gov' } }, fee: '5' } } }],
      [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owner: c, fee: '3' }, argsPerChain: { '1': { owner: a, fee: '5' } } }],
      { '1': [res('deploy-pinned', 'args.owner', 'gov', a)] });
    const { document } = await promoteRun(run, 'override-args');
    expect(document.steps[0]).toEqual(expect.objectContaining({ args: { owner: c, fee: '3' }, argsPerChain: { '1': { owner: { $book: { name: 'gov' } }, fee: '5' } } }));
  });

  it('keeps every element of a global array that holds a pointer', async () => {
    const a = '0x1111111111111111111111111111111111111111' as const; const b = '0x2222222222222222222222222222222222222222' as const; const c = '0x3333333333333333333333333333333333333333' as const;
    const run = bookRun([1],
      [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owners: [{ $book: { name: 'gov' } }, b, c] } }],
      [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owners: [b, c] }, argsPerChain: { '1': { owners: [a, b, c] } } }],
      { '1': [res('deploy-pinned', 'args.owners[0]', 'gov', a)] });
    const { document } = await promoteRun(run, 'array-global');
    expect(document.steps[0]).toMatchObject({ args: { owners: [{ $book: { name: 'gov' } }, b, c] } });
    expect(document.steps[0]).not.toHaveProperty('argsPerChain.1');
  });

  // "Edit and retry" changes run.plan but not run.bookResolutions, so a
  // corrected target must win over the stale resolution.
  it('keeps a literal that edit-and-retry changed away from the resolved address', async () => {
    const a1 = '0x1111111111111111111111111111111111111111' as const; const wrong = '0x2222222222222222222222222222222222222222' as const; const fixed = '0x4444444444444444444444444444444444444444' as const;
    const run = bookRun([1, 10],
      [{ id: 'call', kind: 'call', target: { kind: 'book', name: 'gov' }, signature: 'pause()' }],
      [{ id: 'call', kind: 'call', target: { kind: 'address', address: a1 }, targetPerChain: { '1': { kind: 'address', address: a1 }, '10': { kind: 'address', address: fixed } }, signature: 'pause()' }],
      { '1': [res('call', 'target', 'gov', a1)], '10': [res('call', 'target', 'gov', wrong)] });
    const { preview, document, book } = await promoteRun(run, 'edited');
    expect(preview.referencedEntries[0]?.promotedUses?.[0]?.chains).toEqual({ '1': { behavior: 'pointer', address: a1 }, '10': { behavior: 'kept-literal', address: fixed } });
    expect(document.steps[0]).toMatchObject({ target: { kind: 'book', name: 'gov' }, targetPerChain: { '10': { kind: 'address', address: fixed } } });
    expect(book.entries).toEqual([{ name: 'gov', perChain: { '1': a1 } }]);
    expect(JSON.stringify(book)).not.toContain(wrong);
  });

  it('keeps an edited argument literal and drops an entry no pointer still uses', async () => {
    const wrong = '0x2222222222222222222222222222222222222222' as const; const fixed = '0x4444444444444444444444444444444444444444' as const;
    const run = bookRun([1],
      [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: { owner: { $book: { name: 'gov' } } } }],
      [{ id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', args: {}, argsPerChain: { '1': { owner: fixed } } }],
      { '1': [res('deploy-pinned', 'args.owner', 'gov', wrong)] });
    const { preview, document } = await promoteRun(run, 'edited-arg');
    expect(preview.referencedEntries).toEqual([]);
    expect(document.steps[0]).toMatchObject({ argsPerChain: { '1': { owner: fixed } } });
    expect(JSON.stringify(document)).not.toContain('$book');
    expect(files.has('ignite/addressbook.json')).toBe(false);
  });

  function res(stepId: string, argPath: string, entry: string, address: `0x${string}`) {
    return { stepId, argPath, entry, address, source: 'local' as const, bookHash: HASH };
  }
  function bookRun(chains: number[], submitted: DeploymentPlan['steps'], resolved: DeploymentPlan['steps'], resolutions: NonNullable<RunRecord['bookResolutions']>): RunRecord {
    const run = promotedRun(); run.plan.chains = chains;
    run.bookPlan = { ...globalThis.structuredClone(run.plan), steps: submitted };
    run.plan.steps = resolved; run.bookResolutions = resolutions;
    return run;
  }
  async function promoteRun(run: RunRecord, name: string) {
    const service = makeService({ getRun: async () => run }); const target = { repoPathOrUrl: '/target', name };
    const preview = await service.promote({ mode: 'preview', target, runId: run.id }, 'p1');
    await service.promote({ mode: 'apply', previewId: preview.previewId, target, runId: run.id, hooks: [] }, 'p1');
    const raw = files.get('ignite/addressbook.json');
    return { preview, document: JSON.parse(files.get(`ignite/workflows/${name}.json`)!) as WorkflowDocument, book: (raw ? JSON.parse(raw) : { entries: [] }) as { entries: unknown[] } };
  }

  function makeService(overrides: Partial<WorkflowPromotionServiceDeps> = {}) {
    return new WorkflowPromotionService({
      inspectSource: async () => ({ origin: 'https://example.test/repo.git', commit: SHA, tags: ['v1.0.0'], branch: 'main', dirty: false }),
      readTargetFile: async (_repo, file) => files.get(file) ?? null,
      withWorkflowWriteLock: async (_repo, fn) => fn({ readFile: async (file) => files.get(file) ?? null, writeFile: async (file, contents) => { files.set(file, contents); writes.push({ path: file, contents }); }, restoreFile: async (file, contents) => { if (contents === null) files.delete(file); else files.set(file, contents); } }),
      getRun: async () => undefined,
      getRequiredPlugin: async (id) => ({ id, version: '1' }),
      renderRunArtifact: async (_profile, id) => ({ runId: id }),
      freezeInputs: async () => ({}),
      validateTargetRepo: async () => true,
      ...overrides,
    });
  }
});

function plan(): DeploymentPlan {
  const base = oneSourcePlan();
  const first = base.contracts[0];
  if (first.origin === 'contract-type') throw new Error('test fixture must use a repo contract');
  base.contracts.push(
    { ...first, id: 'two', repoPathOrUrl: '/two' },
    { ...first, id: 'three', repoPathOrUrl: '/three' },
    { ...first, id: 'four', repoPathOrUrl: '/four' },
  );
  return base;
}
function oneSourcePlan(): DeploymentPlan {
  return { schemaVersion: 1, chains: [1], signers: {}, contracts: [{ id: 'one', repoPathOrUrl: '/one', frameworkId: 'foundry', artifactPath: 'out/C.json', contractName: 'C', sourcePath: 'src/C.sol' }], steps: [{ id: 'deploy', kind: 'deploy', contractId: 'one' }] };
}
function promotedRun(): RunRecord {
  const value = oneSourcePlan();
  const first = value.contracts[0];
  if (first.origin === 'contract-type') throw new Error('test fixture must use a repo contract');
  value.contracts = [
    { ...first, id: 'pinned', pin: { url: 'https://pinned.test/repo.git', commit: SHA2, ref: 'fixed', refKind: 'tag' } },
    { ...first, id: 'unpinned', repoPathOrUrl: '/unpinned' },
  ];
  value.steps = [
    { id: 'deploy-pinned', kind: 'deploy', contractId: 'pinned', signerOverride: { global: { pluginId: 'signer', accountId: 'a', address: '0x1111111111111111111111111111111111111111' } } },
    { id: 'deploy-unpinned', kind: 'deploy', contractId: 'unpinned', strategy: { kind: 'plugin', pluginId: 'strategy' } },
    { id: 'call', kind: 'call', target: { kind: 'step', stepId: 'deploy-pinned' }, signerOverride: { global: { pluginId: 'signer', accountId: 'a', address: '0x1111111111111111111111111111111111111111' } } },
  ];
  return {
    schemaVersion: 1, id: 'run-1', profileId: 'p1', name: 'Run', idempotencyKey: 'key', createdAt: '2026-07-14T00:00:00.000Z', updatedAt: '2026-07-14T00:01:00.000Z', status: 'completed', plan: value,
    inputs: {
      pinned: { abi: [], creationBytecode: '0x', compiler: { pluginId: 'foundry', version: '1', settingsHash: HASH }, artifactHash: 'd'.repeat(64), repoDirty: false },
      unpinned: { abi: [], creationBytecode: '0x', compiler: { pluginId: 'foundry', version: '1', settingsHash: HASH }, artifactHash: HASH, repoDirty: false },
    }, rpcSelection: { '1': { endpointId: 'rpc', label: 'RPC', urlFingerprint: HASH } }, validation: { chains: {} }, lanes: {},
  };
}
