import { describe, expect, it } from 'vitest';
import { CREATE2_PROXY_ADDRESS, DeploymentPlanSchema, FrozenInputSchema, MAX_RAW_CALL_DATA_BYTES, PrepareStepRequestSchema, RunRecordSchema, RunSummarySchema, ValidateDeploymentRequestSchema, allowedActions } from '@ignite/api';
import { renderArtifact } from '../../deployments/artifact.js';
import fs from 'node:fs';

const address = '0x0000000000000000000000000000000000000001';
const salt = `0x${'11'.repeat(32)}`;
const contract = { id: 'c', repoPathOrUrl: '/repo', frameworkId: 'foundry', artifactPath: 'out/C.json', contractName: 'C', sourcePath: 'src/C.sol' };

describe('D5 plan wire schema', () => {
  it('accepts matching source pins and rejects ambiguous repo identities', () => {
    const pin = { url: 'https://example.test/repo.git', commit: 'a'.repeat(40), ref: 'v1', refKind: 'tag' as const };
    const pinned = { ...contract, repoPathOrUrl: pin.url, pin };
    expect(() => DeploymentPlanSchema.parse({ schemaVersion: 1, contracts: [pinned], steps: [{ id: 'deploy', kind: 'deploy', contractId: 'c' }], chains: [1], signers: {} })).not.toThrow();
    expect(() => DeploymentPlanSchema.parse({ schemaVersion: 1, contracts: [{ ...pinned, repoPathOrUrl: 'https://other.test/repo.git' }], steps: [{ id: 'deploy', kind: 'deploy', contractId: 'c' }], chains: [1], signers: {} })).toThrow(/pin/i);
  });
  it('keeps D3 deploy plans parseable and accepts calls, refs, and strategies', () => {
    const d3 = { schemaVersion: 1, contracts: [contract], steps: [{ id: 'deploy', kind: 'deploy', contractId: 'c' }], chains: [1], signers: {} };
    expect(DeploymentPlanSchema.parse(d3)).toEqual(d3);
    const d5 = { ...d3, steps: [
      { id: 'deploy', kind: 'deploy', contractId: 'c', strategy: { kind: 'create2', salt }, libraries: { 'src/L.sol:L': { kind: 'address', address } } },
      { id: 'call', kind: 'call', target: { kind: 'step', stepId: 'deploy' }, signature: 'setOwner(address)', payable: false, args: { owner: { $ref: { kind: 'step', stepId: 'deploy' } } } },
    ] };
    expect(DeploymentPlanSchema.parse(d5)).toEqual(d5);
  });
  it('accepts raw call data and keeps it exclusive of ABI-encoded call fields', () => {
    const base = { schemaVersion: 1, contracts: [contract], chains: [1], signers: {} };
    const raw = { id: 'raw', kind: 'call', target: { kind: 'address', address }, data: `0x${'11'.repeat(32)}6000`, value: '1' };
    const parse = (step: Record<string, unknown>) => DeploymentPlanSchema.safeParse({ ...base, steps: [{ id: 'deploy', kind: 'deploy', contractId: 'c' }, step] });
    expect(parse(raw).success).toBe(true);
    for (const [field, extra] of [['signature', 'ping()'], ['payable', false], ['args', {}], ['argsPerChain', { '1': {} }]] as const) {
      const result = parse({ ...raw, [field]: extra });
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.message)).toContain(`data is mutually exclusive with ${field}`);
    }
    for (const data of ['0x', '0x6', '0xzz', '6000', `0x${'00'.repeat(MAX_RAW_CALL_DATA_BYTES + 1)}`]) expect(parse({ ...raw, data }).success).toBe(false);
    expect(parse({ ...raw, data: `0x${'00'.repeat(MAX_RAW_CALL_DATA_BYTES)}` }).success).toBe(true);
  });
  it('makes prepare context server-authoritative and validates persisted unlinked bytecode containment', () => {
    expect(PrepareStepRequestSchema.parse({ contracts: [contract], steps: [{ id: 'deploy', kind: 'deploy', contractId: 'c', strategy: { kind: 'create2', salt } }], stepId: 'deploy', chainIds: [1] }).stepId).toBe('deploy');
    expect(() => FrozenInputSchema.parse({ abi: [], creationBytecode: '0x60zz', creationCodeLinkReferences: { 'src/L.sol': { L: [{ start: 0, length: 20 }] } }, compiler: { pluginId: 'f', version: '1', settingsHash: 'a'.repeat(64) }, artifactHash: 'a'.repeat(64), repoDirty: false })).toThrow();
    const input = FrozenInputSchema.parse({ abi: [], creationBytecode: '0x6000', runtimeBytecode: `0x60${'zz'.repeat(20)}00`, runtimeBytecodeLinkReferences: { 'src/L.sol': { L: [{ start: 1, length: 20 }] } }, compiler: { pluginId: 'f', version: '1', settingsHash: 'a'.repeat(64) }, artifactHash: 'a'.repeat(64), repoDirty: false });
    expect(input.runtimeBytecode).toBe(`0x60${'zz'.repeat(20)}00`);
    expect(() => FrozenInputSchema.parse({ ...input, runtimeBytecode: '0x60zz', runtimeBytecodeLinkReferences: { 'src/L.sol': { L: [{ start: 0, length: 20 }] } } })).toThrow();
    expect(() => FrozenInputSchema.parse({ ...input, runtimeBytecode: undefined })).toThrow();
    expect(() => FrozenInputSchema.parse({ ...input, runtimeBytecode: `0x${'00'.repeat(1024 * 1024 + 1)}`, runtimeBytecodeLinkReferences: undefined })).toThrow();
  });
  it('exposes collision verbs and suppresses unknown-hash confirmation without intent', () => {
    expect(allowedActions({ reason: 'create2-collision', capability: 'sign-and-send', submitted: false, hasIntent: false })).toEqual(['accept-deployed', 'retry', 'skip', 'abort-lane']);
    expect(allowedActions({ reason: 'needs-review', capability: 'sign-and-send', submitted: false, hasIntent: false })).not.toContain('confirm-hash');
  });
});

describe('D5 record compatibility and D6 workflow widening', () => {
  // A pristine D5 run record. D6 widening must keep this parsing forever and
  // the artifact must regenerate deterministically.
  const d5Record = {
    schemaVersion: 1,
    id: 'run-d3',
    profileId: 'p1',
    name: 'legacy run',
    idempotencyKey: 'k1',
    createdAt: '2026-07-10T12:00:00.000Z',
    updatedAt: '2026-07-10T12:05:00.000Z',
    plan: {
      schemaVersion: 1,
      contracts: [
        {
          id: 'token',
          repoPathOrUrl: '/home/user/repo',
          frameworkId: 'foundry',
          artifactPath: 'out/Token.sol/Token.json',
          contractName: 'Token',
          sourcePath: 'src/Token.sol',
        },
      ],
      steps: [{ id: 's1', kind: 'deploy', contractId: 'token', strategy: { kind: 'create2', salt } }],
      chains: [31337],
      signers: {
        global: {
          pluginId: 'private-key',
          accountId: 'a1',
          address: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
        },
      },
    },
    inputs: {
      token: {
        abi: [],
        creationBytecode: '0x6000',
        compiler: { pluginId: 'foundry', version: '1.0.0', settingsHash: 'a'.repeat(64) },
        artifactHash: 'b'.repeat(64),
        repoDirty: false,
      },
    },
    rpcSelection: {
      '31337': { endpointId: 'rpc1', label: 'Anvil', urlFingerprint: 'c'.repeat(64) },
    },
    validation: {
      chains: {
        '31337': {
          rpc: { ok: true, blocking: false, message: 'ok' },
          signers: { ok: true, blocking: false, message: 'ok' },
          args: { ok: true, blocking: false, message: 'ok' },
          estimation: { ok: true, blocking: false, message: 'ok' },
          balance: { ok: true, blocking: false, message: 'ok' },
          inputs: { ok: true, blocking: false, message: 'ok' },
        },
      },
    },
    lanes: {
      '31337': {
        chainId: 31337,
        status: 'completed',
        currentStepIndex: 1,
        steps: [
          {
            stepId: 's1',
            status: 'confirmed',
            address: '0x5fbdb2315678afecb367f032d93f642f64180aa3',
            attempts: [
              {
                id: 'att1',
                startedAt: '2026-07-10T12:01:00.000Z',
                endedAt: '2026-07-10T12:02:00.000Z',
                txHash: `0x${'d'.repeat(64)}`,
                nonce: 0,
                gasUsed: '100000',
                effectiveGasPrice: '1000000000',
                blockNumber: 1,
                txStatus: 'success',
              },
            ],
          },
        ],
      },
    },
    status: 'completed',
  };

  it('parses a pristine D5 run record under the widened schema', () => {
    expect(() => RunRecordSchema.parse(d5Record)).not.toThrow();
  });

  it('round-trips lane JIT facts and provisional review details', () => {
    const record = structuredClone(d5Record) as any;
    record.lanes['31337'].steps[0].salt = salt;
    record.lanes['31337'].steps[0].notes = ['mined during run'];
    record.validation.chains['31337'].create2 = { ok: true, blocking: false, message: 'ready', details: { predicted: { s1: { predictedAddress: address, provisional: true } }, provisionalSteps: [{ stepId: 's1', predictedAddress: address, note: 'mined during run' }] } };
    expect(RunRecordSchema.parse(record)).toMatchObject({ lanes: { '31337': { steps: [{ salt, notes: ['mined during run'] }] } }, validation: { chains: { '31337': { create2: { details: { provisionalSteps: [{ stepId: 's1' }] } } } } } });
  });

  it('regenerates the pristine D5 artifact byte-identically with D6 optionals absent', () => {
    const record = RunRecordSchema.parse(d5Record);
    const artifact = renderArtifact(record);
    expect(artifact.schemaVersion).toBe(2);
    const step = artifact.lanes['31337'].steps[0];
    expect(step).not.toHaveProperty('pointers');
    expect(step).not.toHaveProperty('call');
    expect(step).not.toHaveProperty('libraries');
    expect(artifact.lanes['31337']).not.toHaveProperty('simulationTier');
    const golden = fs.readFileSync(new URL('./fixtures/d5-artifact.golden.json', import.meta.url), 'utf8');
    expect(`${JSON.stringify(artifact, null, 2)}\n`).toBe(golden);
  });

  it('round-trips a D6 workflow-bound record and renders additive provenance', () => {
    const commit = 'd'.repeat(40);
    const record = structuredClone(d5Record) as any;
    record.plan.contracts[0].repoPathOrUrl = 'https://example.test/token.git';
    record.plan.contracts[0].pin = { url: 'https://example.test/token.git', commit, ref: 'v2.0.0', refKind: 'tag' };
    record.plan.steps[0].args = { owner: address };
    record.workflow = {
      repoPathOrUrl: '/workspace', name: 'release', docHash: 'e'.repeat(64), hooks: ['chronicles'],
      resolutions: [{ stepId: 's1', path: '/args/owner', chainId: 31337, address, source: 'suggestion', via: { kind: 'artifact', runId: 'older' } }],
      acknowledgeArtifactDrift: { token: { expected: '1'.repeat(64), actual: '2'.repeat(64) } },
    };
    record.hookRuns = { chronicles: { status: 'completed', jobId: 'job-1', notes: ['logged'] } };
    record.repoArtifact = { path: 'ignite/deployments/release/run-d3.json', status: 'written', updatedAt: record.updatedAt };
    record.validation.run = {
      workflow: { ok: true, blocking: false, message: 'bound' },
      outputs: { ok: true, blocking: false, message: 'ready' },
    };

    const parsed = RunRecordSchema.parse(record);
    expect(parsed).toEqual(record);
    expect(RunSummarySchema.parse({ id: parsed.id, profileId: parsed.profileId, name: parsed.name, createdAt: parsed.createdAt, updatedAt: parsed.updatedAt, status: parsed.status, chains: [31337], workflow: { name: 'release' } }).workflow?.name).toBe('release');
    const artifact = renderArtifact(parsed);
    expect(artifact.workflow).toEqual({ name: 'release', docHash: 'e'.repeat(64) });
    expect(artifact.contracts[0].versionLabel).toBe('v2.0.0');
    expect(artifact.lanes['31337'].steps[0].pointers).toContainEqual({ path: '/args/owner', stepId: 's1', address, source: 'suggestion', via: 'artifact:older' });
  });

  it('accepts only step-rooted RFC 6901 resolution paths and drift acknowledgements', () => {
    const base = { plan: d5Record.plan, rpcSelection: { '31337': 'rpc1' } };
    const workflow = {
      repoPathOrUrl: '/workspace', name: 'release', hooks: ['chronicles'],
      acknowledgeArtifactDrift: { token: { expected: '1'.repeat(64), actual: '2'.repeat(64) } },
    };
    for (const pointer of ['/args/owner', '/args/nested/0', '/target', '/libraries/src~1Lib.sol:Lib']) {
      expect(() => ValidateDeploymentRequestSchema.parse({ ...base, workflow: { ...workflow, resolutions: [{ stepId: 's1', path: pointer, chainId: 31337, address, source: 'manual' }] } })).not.toThrow();
    }
    for (const pointer of ['', '/args', '/target/address', '/libraries', '/libraries/src/Lib.sol:Lib', '/value', '/args/bad~2escape']) {
      expect(() => ValidateDeploymentRequestSchema.parse({ ...base, workflow: { ...workflow, resolutions: [{ stepId: 's1', path: pointer, chainId: 31337, address, source: 'manual' }] } })).toThrow();
    }
  });

  describe('create2 call steps', () => {
    const base = { id: 'v2', kind: 'call' as const, target: { kind: 'address' as const, address: CREATE2_PROXY_ADDRESS }, create2: { salt: `0x${'00'.repeat(32)}`, initcode: '0x6000', inputs: [{ name: 'feeToSetter', type: 'address' }] }, args: { feeToSetter: '0x1111111111111111111111111111111111111111' } };
    const contract = { id: 'c', repoPathOrUrl: '/repo', frameworkId: 'foundry', artifactPath: 'C.json', contractName: 'C', sourcePath: 'src/C.sol' };
    const parse = (step: unknown) => DeploymentPlanSchema.safeParse({ schemaVersion: 1, contracts: [contract], steps: [step], chains: [1], signers: {} });

    it('accepts a create2 call to the CREATE2 proxy', () => {
      expect(parse(base).success).toBe(true);
    });

    it('rejects create2 alongside data or a signature', () => {
      expect(parse({ ...base, data: '0x6000' }).success).toBe(false);
      expect(parse({ ...base, signature: 'f()' }).success).toBe(false);
    });

    it('rejects a create2 call to any other target', () => {
      expect(parse({ ...base, target: { kind: 'address', address: '0x2222222222222222222222222222222222222222' } }).success).toBe(false);
      expect(parse({ ...base, target: { kind: 'step', stepId: 'x' } }).success).toBe(false);
    });

    it('accepts Solidity ABI input types and rejects typos at the input path', () => {
      for (const type of ['address', 'bool', 'string', 'bytes', 'bytes32', 'uint', 'uint256', 'int8', 'address[]', 'uint256[2][]'])
        expect(parse({ ...base, create2: { ...base.create2, inputs: [{ name: 'feeToSetter', type }] } }).success, type).toBe(true);
      for (const type of ['adress', 'uint7', 'uint264', 'bytes0', 'bytes33', 'tuple', '(address)', 'address[0]', 'Address']) {
        const result = parse({ ...base, create2: { ...base.create2, inputs: [{ name: 'feeToSetter', type }] } });
        expect(result.success, type).toBe(false);
        expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: ['steps', 0, 'create2', 'inputs', 0, 'type'], message: `${type} is not a Solidity ABI type` }));
      }
    });

    it('rejects args that are not create2 inputs', () => {
      expect(parse({ ...base, args: { owner: '0x1111111111111111111111111111111111111111' } }).success).toBe(false);
    });
  });

  // An ownership handover only calls contracts that already exist.
  describe('calls-only plans', () => {
    const base = { schemaVersion: 1, contracts: [], chains: [1], signers: {} };
    const owner = '0x1111111111111111111111111111111111111111';
    it('accepts a plan of calls to book entries or addresses with no contracts', () => {
      expect(DeploymentPlanSchema.safeParse({ ...base, steps: [
        { id: 'a', kind: 'call', target: { kind: 'book', name: 'v2-factory' }, signature: 'setFeeToSetter(address)', args: { arg0: owner } },
        { id: 'b', kind: 'call', target: { kind: 'address', address: owner }, signature: 'setOwner(address)', args: { arg0: owner } },
      ] }).success).toBe(true);
    });
    it('accepts a raw initcode step and a call to the contract it creates, with no contracts', () => {
      const proxy = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
      expect(DeploymentPlanSchema.safeParse({ ...base, steps: [
        { id: 'factory', kind: 'call', target: { kind: 'address', address: proxy }, create2: { mode: 'create', initcode: '0x6000', inputs: [{ name: '_feeToSetter', type: 'address' }] }, args: { _feeToSetter: owner } },
        { id: 'pair', kind: 'call', target: { kind: 'step', stepId: 'factory' }, signature: 'createPair(address,address)', args: { arg0: owner, arg1: proxy } },
      ] }).success).toBe(true);
    });
    it('still requires a contract when a call targets a step', () => {
      expect(DeploymentPlanSchema.safeParse({ ...base, steps: [{ id: 'a', kind: 'call', target: { kind: 'step', stepId: 'x' } }] }).success).toBe(false);
    });
  });
});
