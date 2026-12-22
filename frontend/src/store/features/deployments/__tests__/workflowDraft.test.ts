// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import type { WorkflowDocument } from '@ignite/api';
import {
  confirmExternalResolution,
  deployDraftReducer,
  hydrateWorkflowDraft,
  toggleWorkflowStep,
  setStepSigner,
  setArg,
  acceptWorkflowPinUpdate,
  setWorkflowRunHooks,
  acknowledgeArtifactDrift,
  addContracts,
  deployDraftInitialState,
  draftBookBinding,
  draftIsActive,
  removeContract,
} from '../deployDraftSlice';
import {
  workflowDocumentFromDraft,
  workflowDraftIsDirty,
  workflowRunRequestFromDraft,
} from '../workflowDraft';
import {
  workflowDefaultRunName,
  workflowStepLabels,
} from '../../../../routes/deploy/steps/ReviewStep';

const document: WorkflowDocument = {
  schemaVersion: 1,
  description: 'A release',
  sources: [
    {
      id: 'token',
      repo: {
        url: 'https://example.com/token.git',
        commit: '1'.repeat(40),
        ref: 'v1.0.0',
        refKind: 'tag',
      },
      frameworkId: 'foundry',
      sourcePath: 'src/Token.sol',
      contractName: 'Token',
      artifactPath: 'out/Token.sol/Token.json',
      artifactHash: 'a'.repeat(64),
    },
  ],
  steps: [
    {
      id: 'deploy-a',
      kind: 'deploy',
      contractId: 'token',
      strategy: {
        kind: 'create2',
        salt: `0x${'0'.repeat(64)}`,
        acknowledgeDeployed: {
          '1': {
            predictedAddress: '0x1111111111111111111111111111111111111111',
            initcodeHash: `0x${'2'.repeat(64)}`,
          },
        },
      },
    },
    { id: 'deploy-b', kind: 'deploy', contractId: 'token' },
    {
      id: 'call-a',
      kind: 'call',
      target: { kind: 'step', stepId: 'deploy-a' },
    },
  ],
  defaultChains: [1, 10],
  requiredPlugins: [{ id: 'foundry', version: '1' }],
  outputs: { hooks: ['chronicles-logger'] },
};

describe('workflow deploy drafts', () => {
  it('hydrates pins, multiple deploy steps per source, strategies, outputs, and step-keyed inclusion', () => {
    const state = deployDraftReducer(
      undefined,
      hydrateWorkflowDraft({
        repoPathOrUrl: '/workspace',
        name: 'release',
        docHash: 'b'.repeat(64),
        document,
      })
    );
    expect(state.contracts[0]).toMatchObject({
      id: 'token',
      repoPathOrUrl: 'https://example.com/token.git',
      pin: document.sources[0].origin === 'contract-type' ? undefined : document.sources[0].repo,
    });
    expect(state.steps.map((step) => step.id)).toEqual([
      'deploy-a',
      'deploy-b',
      'call-a',
    ]);
    expect(state.deployExtras['deploy-a'].strategy.kind).toBe('create2');
    expect(state.workflowRef).toMatchObject({
      repoPathOrUrl: '/workspace',
      name: 'release',
      baseDocHash: 'b'.repeat(64),
    });
    expect(state.workflowIncludedStepIds).toEqual({
      'deploy-a': true,
      'deploy-b': true,
      'call-a': true,
    });
    expect(state.chains).toEqual([]);
    expect(state.workflowOutputs).toEqual({ hooks: ['chronicles-logger'] });
  });

  it('hydrates and serializes a contract-type wrapper source without changing its encoded initializer', () => {
    const contractTypeDocument: WorkflowDocument = {
      schemaVersion: 1,
      sources: [{ id: 'impl', repo: { url: 'https://example.com/impl.git', commit: '1'.repeat(40) }, frameworkId: 'foundry', sourcePath: 'src/Impl.sol', contractName: 'Impl', artifactPath: 'out/Impl.json' }, { id: 'proxy', origin: 'contract-type', contractName: 'Proxy', pluginId: 'proxy-plugin', artifactKey: 'proxy', versionLabel: 'v1', contentHash: 'a'.repeat(64) }],
      steps: [{ id: 'deploy-impl', kind: 'deploy', contractId: 'impl' }, { id: 'deploy-proxy', kind: 'deploy', contractId: 'proxy', wraps: { stepId: 'deploy-impl', contractTypePluginId: 'proxy-plugin' }, args: { _data: { $encode: { contractId: 'impl', fn: 'initialize(address)', args: { owner: '0x1111111111111111111111111111111111111111' } } } } }],
      requiredPlugins: [{ id: 'foundry', version: '1' }, { id: 'proxy-plugin', version: 'v1' }], outputs: { hooks: [] },
    };
    const state = deployDraftReducer(undefined, hydrateWorkflowDraft({ repoPathOrUrl: '/workspace', name: 'proxy', docHash: 'b'.repeat(64), document: contractTypeDocument }));
    expect(state.contracts.find((source) => source.id === 'proxy')).toMatchObject({ origin: 'contract-type', contentHash: 'a'.repeat(64) });
    expect(state.steps.find((step) => step.id === 'deploy-proxy')).toMatchObject({ wraps: { stepId: 'deploy-impl' }, args: contractTypeDocument.steps[1].args });
    expect(workflowDocumentFromDraft(state).steps[1]).toMatchObject(contractTypeDocument.steps[1]);
  });

  it('round-trips raw call data from a workflow through the draft and back', () => {
    const raw = { id: 'raw', kind: 'call' as const, target: { kind: 'address' as const, address: `0x${'4'.repeat(40)}` }, data: `0x${'11'.repeat(32)}6000` };
    const rawDocument: WorkflowDocument = { ...document, steps: [...document.steps, raw] };
    const state = deployDraftReducer(undefined, hydrateWorkflowDraft({ repoPathOrUrl: '/workspace', name: 'release', docHash: 'b'.repeat(64), document: rawDocument }));
    expect(state.steps.find((step) => step.id === 'raw')).toMatchObject({ data: raw.data });
    expect(workflowDocumentFromDraft(state).steps.find((step) => step.id === 'raw')).toEqual(raw);
  });

  it('sanitizes workflow contract names before they reach review labels and default run names', () => {
    const hostile = '\u202eTreasury\u0000\u2066';
    const hostileDocument: WorkflowDocument = {
      ...document,
      sources: document.sources.map((source) => ({
        ...source,
        contractName: hostile,
      })),
    };
    const state = deployDraftReducer(
      undefined,
      hydrateWorkflowDraft({
        repoPathOrUrl: '/workspace',
        name: 'release',
        docHash: 'b'.repeat(64),
        document: hostileDocument,
      })
    );

    expect(state.contracts[0]?.contractName).toBe('Treasury');
    expect(workflowStepLabels(document, state.contracts)['deploy-a']).toBe(
      'Treasury'
    );
    expect(workflowDefaultRunName(state.contracts)).toBe('Deploy Treasury');
  });

  it('labels raw-data call steps distinctly from empty calls', () => {
    const target = { kind: 'address' as const, address: `0x${'4'.repeat(40)}` };
    const labels = workflowStepLabels(
      {
        steps: [
          { id: 'raw', kind: 'call', data: '0x6000' },
          { id: 'empty', kind: 'call' },
          { id: 'c2', kind: 'call', create2: { salt: `0x${'0'.repeat(64)}`, initcode: '0x6000' } },
          { id: 'c1', kind: 'call', create2: { mode: 'create', initcode: '0x6000' } },
        ].map((step) => ({ ...step, target })) as never,
      },
      []
    );
    expect(labels).toEqual({ raw: 'Raw call #1', empty: 'Call #2', c2: 'Create2 initcode #3', c1: 'Create initcode #4' });
  });

  it('toggles inclusion by step id and records a confirmed external resolution', () => {
    let state = deployDraftReducer(
      undefined,
      hydrateWorkflowDraft({
        repoPathOrUrl: '/workspace',
        name: 'release',
        docHash: 'b'.repeat(64),
        document,
      })
    );
    state = deployDraftReducer(state, toggleWorkflowStep('deploy-a'));
    state = deployDraftReducer(
      state,
      confirmExternalResolution({
        stepId: 'call-a',
        path: '/target',
        chainId: 1,
        address: '0x3333333333333333333333333333333333333333',
        source: 'manual',
      })
    );
    expect(state.workflowIncludedStepIds?.['deploy-a']).toBe(false);
    expect(state.externalResolutions).toEqual([
      {
        stepId: 'call-a',
        path: '/target',
        chainId: 1,
        address: '0x3333333333333333333333333333333333333333',
        source: 'manual',
      },
    ]);
  });

  it('serializes a signer-free workflow document and detects drift', () => {
    let state = deployDraftReducer(
      undefined,
      hydrateWorkflowDraft({
        repoPathOrUrl: '/workspace',
        name: 'release',
        docHash: 'b'.repeat(64),
        document,
      })
    );
    expect(workflowDocumentFromDraft(state)).not.toHaveProperty('defaultChains');
    expect(workflowDraftIsDirty(state)).toBe(true);
    state = deployDraftReducer(
      state,
      setStepSigner({
        stepId: 'deploy-a',
        cascade: {
          global: {
            pluginId: 'wallet',
            accountId: 'one',
            address: '0x4444444444444444444444444444444444444444',
          },
        },
      })
    );
    state = deployDraftReducer(
      state,
      setArg({
        stepId: 'deploy-b',
        key: 'owner',
        value: '0x5555555555555555555555555555555555555555',
      })
    );
    const serialized = workflowDocumentFromDraft(state);
    expect(serialized.steps[0]).not.toHaveProperty('signerOverride');
    expect(serialized.steps[1]).toHaveProperty(
      'args.owner',
      '0x5555555555555555555555555555555555555555'
    );
    expect(workflowDraftIsDirty(state)).toBe(true);
  });

  it('accepts an update by rewriting the source pin in the editable draft', () => {
    let state = deployDraftReducer(
      undefined,
      hydrateWorkflowDraft({
        repoPathOrUrl: '/workspace',
        name: 'release',
        docHash: 'b'.repeat(64),
        document,
      })
    );
    state = deployDraftReducer(
      state,
      acceptWorkflowPinUpdate({
        sourceId: 'token',
        commit: '9'.repeat(40),
        ref: 'v2.0.0',
        refKind: 'tag',
      })
    );
    const contract = state.contracts[0];
    const source = workflowDocumentFromDraft(state).sources[0];
    if (contract.origin === 'contract-type' || source.origin === 'contract-type') throw new Error('test fixture must use repo sources');
    expect(contract.pin).toMatchObject({
      commit: '9'.repeat(40),
      ref: 'v2.0.0',
    });
    expect(source.repo).toMatchObject({
      commit: '9'.repeat(40),
      ref: 'v2.0.0',
    });
    expect(workflowDocumentFromDraft(state).sources[0]).not.toHaveProperty('artifactHash');
    expect(state.workflowDocument?.sources[0]).toEqual(document.sources[0]);
    expect(workflowDraftIsDirty(state)).toBe(true);
  });

  it('keeps per-run hook selection and drift acknowledgements out of the saved document', () => {
    let state = deployDraftReducer(
      undefined,
      hydrateWorkflowDraft({
        repoPathOrUrl: '/workspace',
        name: 'release',
        docHash: 'b'.repeat(64),
        document,
      })
    );
    state = deployDraftReducer(state, setWorkflowRunHooks(['extra-hook']));
    state = deployDraftReducer(
      state,
      acknowledgeArtifactDrift({
        sourceId: 'token',
        expected: 'c'.repeat(64),
        actual: 'd'.repeat(64),
      })
    );
    expect(state.workflowRunHooks).toEqual(['extra-hook']);
    expect(state.acknowledgeArtifactDrift).toEqual({
      token: { expected: 'c'.repeat(64), actual: 'd'.repeat(64) },
    });
    expect(workflowDocumentFromDraft(state).outputs.hooks).toEqual([
      'chronicles-logger',
    ]);
    expect(workflowRunRequestFromDraft(state, ['extra-hook'])).toEqual({
      repoPathOrUrl: '/workspace',
      name: 'release',
      hooks: ['extra-hook'],
      resolutions: [],
      acknowledgeArtifactDrift: {
        token: { expected: 'c'.repeat(64), actual: 'd'.repeat(64) },
      },
    });
  });
  // Pages checked `contracts.length > 0`, so a calls-only workflow draft (an
  // ownership handover) was persisted but treated as no draft at all.
  it('treats a calls-only workflow draft as an active draft', () => {
    expect(draftIsActive(deployDraftInitialState)).toBe(false);
    const callsOnly = {
      ...deployDraftInitialState,
      workflowRef: { repoPathOrUrl: '/workspace', name: 'handover', docHash: 'c'.repeat(64) },
      steps: [{ id: 'transfer', kind: 'call' as const }],
    } as unknown as typeof deployDraftInitialState;
    expect(draftIsActive(callsOnly)).toBe(true);
    expect(draftIsActive({ ...callsOnly, steps: [] })).toBe(false);
    const withContract = deployDraftReducer(undefined, addContracts([{ id: 'a', repoPathOrUrl: '/r', frameworkId: 'foundry', artifactPath: 'A.json', contractName: 'A', sourcePath: 'A.sol' }]));
    expect(draftIsActive(withContract)).toBe(true);
    // Adding a contract to an active calls-only draft is an addition the
    // sidebar badge should report, not the start of a new session.
    const added = deployDraftReducer(callsOnly, addContracts([{ id: 'a', repoPathOrUrl: '/r', frameworkId: 'foundry', artifactPath: 'A.json', contractName: 'A', sourcePath: 'A.sol' }]));
    expect(added.unseenIds).toEqual(['a']);
    // Removing it again must not wipe the handover's call steps.
    const removed = deployDraftReducer(added, removeContract('a'));
    expect(removed.workflowRef).toEqual(callsOnly.workflowRef);
    expect(removed.steps).toEqual(callsOnly.steps);
    expect(draftIsActive(removed)).toBe(true);
  });
  // Prepare and storage-trace requests resolve $book server-side and need the
  // same binding validation uses, or a repo workflow reads the local book.
  it('derives the book binding sent with pointer-resolving requests', () => {
    const ref = { repoPathOrUrl: '/workspace', name: 'handover', docHash: 'c'.repeat(64) };
    expect(draftBookBinding(deployDraftInitialState)).toBeUndefined();
    expect(draftBookBinding({ workflowRef: ref } as never)).toEqual({ repoPathOrUrl: '/workspace' });
    expect(draftBookBinding({ workflowRef: { ...ref, local: true } } as never)).toEqual({ repoPathOrUrl: '/workspace', local: true });
  });
});
