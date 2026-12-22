import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import {
  CREATE2_PROXY_ADDRESS,
  CREATE2_PROXY_RUNTIME_CODE,
  CREATEX_ADDRESS,
  type DeploymentPlan,
  type FrozenInputs,
  type RepoContractSource,
} from '@ignite/api';
import { storageSlotChanges, validatePlan } from '../../deployments/validation.js';
import { initcodeHashOf, predictCreate2Address } from '../../deployments/create2.js';
import { buildChainPredictions, buildInitcode, clearProvisionalPredictionCache } from '../../deployments/schedule.js';
import { DeploymentTypeService } from '../../deployments/DeploymentTypeService.js';
import { predictCreate3Address } from '../../deployments/create3.js';

const ADDRESS = '0x0000000000000000000000000000000000000001';
const HASH = 'b'.repeat(64);

function plan(overrides: Partial<DeploymentPlan> = {}): DeploymentPlan {
  return {
    schemaVersion: 1,
    chains: [1],
    contracts: [
      {
        id: 'token',
        repoPathOrUrl: '/repo/token',
        frameworkId: 'foundry',
        artifactPath: 'out/Token.json',
        contractName: 'Token',
        sourcePath: 'src/Token.sol',
      },
    ],
    signers: {
      global: { pluginId: 'key', accountId: 'account', address: ADDRESS },
    },
    steps: [
      {
        id: 'deploy-token',
        kind: 'deploy',
        contractId: 'token',
        args: { supply: '1' },
      },
    ],
    ...overrides,
  };
}

function repoContract(): RepoContractSource {
  const contract = plan().contracts[0];
  if (contract.origin === 'contract-type') throw new Error('test fixture must use a repo contract');
  return contract;
}

const frozen: FrozenInputs = {
  token: {
    abi: [
      { type: 'constructor', inputs: [{ name: 'supply', type: 'uint256' }] },
    ],
    creationBytecode: '0x60006000',
    compiler: { pluginId: 'foundry', version: '1.0.0', settingsHash: HASH },
    artifactHash: HASH,
    repoDirty: false,
  },
};

function deps(overrides: Record<string, unknown> = {}): any {
  const estimateGas = vi.fn(async () => 100n);
  const getBalance = vi.fn(async () => 10_000n);
  const estimateFeesPerGas = vi.fn(async () => ({
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 1n,
  }));
  const updateVerification = vi.fn(async () => undefined);
  return {
    freezeInputs: vi.fn(async () => frozen),
    resolveRpcEndpoint: vi.fn(async (_chainId: number, endpointId: string) => ({
      id: endpointId,
      label: 'Anvil',
      url: 'https://rpc.example/secret',
    })),
    verifyRpcEndpoint: vi.fn(async () => ({
      ok: true,
      reportedChainId: 1,
      chainIdMatch: true,
      blockAgeSeconds: 2,
      checkedAt: '2026-07-10T00:00:00.000Z',
    })),
    updateVerification,
    listAccounts: vi.fn(async () => [
      {
        pluginId: 'key',
        name: 'Key',
        state: 'ok',
        accounts: [{ id: 'account', address: ADDRESS }],
      },
    ]),
    createClient: vi.fn(() => ({
      estimateGas: overrides.estimateGas ?? estimateGas,
      getBalance: overrides.getBalance ?? getBalance,
      estimateFeesPerGas: overrides.estimateFeesPerGas ?? estimateFeesPerGas,
    })),
    estimateGas,
    getBalance,
    estimateFeesPerGas,
    captureBundles: vi.fn(async (inputs: FrozenInputs) => {
      for (const input of Object.values(inputs)) input.bundleHash = HASH;
      return { token: { bundleHash: HASH } };
    }),
    resolveExplorers: vi.fn(async () => []),
    resolveVerifierTrust: vi.fn(async () => ({
      metadata: { configFields: [] },
      grant: { trust: 'native', net: true, repoWrite: true, secrets: [] },
    })),
    ...overrides,
  };
}

describe('validatePlan', () => {
  it('builds one nonce snapshot and keeps dynamic plugin estimates provisional', async () => {
    const nonce = vi.fn(async () => 7);
    const salt = `0x${'22'.repeat(32)}` as const;
    const prepared = vi.fn(async (_pluginId: string, input: { initcode: `0x${string}` }) => ({ salt, predictedAddress: predictCreate2Address(salt, initcodeHashOf(input.initcode)), notes: ['mined'] }));
    const hookFrozen = { ...frozen, hook: { ...frozen.token, abi: [{ type: 'constructor', inputs: [{ name: 'owner', type: 'address' }] }] } };
    const snapshot = await buildChainPredictions(plan({ steps: [
      { id: 'plain', kind: 'deploy', contractId: 'token', args: { supply: '1' } },
      { id: 'hook', kind: 'deploy', contractId: 'hook', args: { owner: { $ref: { kind: 'step', stepId: 'plain' } } }, strategy: { kind: 'plugin', pluginId: 'hook', prepared: { '1': { predictedAddress: ADDRESS, initcodeHash: `0x${'44'.repeat(32)}` } } } },
    ] }), hookFrozen, 1, { client: { getTransactionCount: nonce }, deploymentTypes: { prepare: prepared } as any });
    expect(nonce).toHaveBeenCalledOnce();
    expect(prepared).toHaveBeenCalledOnce();
    expect(snapshot.entries.hook).toMatchObject({ provisional: true, notes: ['mined'] });
    expect(snapshot.predictions.hook).toBeUndefined();
  });

  it('degrades a provisional plugin result with a mismatched predicted address', async () => {
    clearProvisionalPredictionCache();
    const hookFrozen = { ...frozen, hook: { ...frozen.token, abi: [{ type: 'constructor', inputs: [{ name: 'owner', type: 'address' }] }] } };
    const candidate = plan({ steps: [
      { id: 'plain', kind: 'deploy', contractId: 'token', args: { supply: '1' } },
      { id: 'hook', kind: 'deploy', contractId: 'hook', args: { owner: { $ref: { kind: 'step', stepId: 'plain' } } }, strategy: { kind: 'plugin', pluginId: 'hook' } },
    ] });
    const snapshot = await buildChainPredictions(candidate, hookFrozen, 1, {
      client: { getTransactionCount: async () => 1 },
      deploymentTypes: { prepare: async () => ({ salt: `0x${'33'.repeat(32)}`, predictedAddress: ADDRESS, notes: [] }) } as any,
    });
    expect(snapshot.entries.hook).toEqual({ absent: true, provisional: true, reason: 'deployment type returned a mismatched predicted address' });
  });

  it('records nonce snapshot failures for simulation to retry', async () => {
    const snapshot = await buildChainPredictions(plan(), frozen, 1, {
      client: { getTransactionCount: async () => { throw new Error('RPC nonce unavailable'); } },
    });
    expect(snapshot).toMatchObject({ nonceError: 'RPC nonce unavailable' });
  });

  it('evicts rejected provisional prepares and clears successful entries on plugin invalidation', async () => {
    clearProvisionalPredictionCache();
    const salt = `0x${'66'.repeat(32)}` as const;
    const hookFrozen = { ...frozen, hook: { ...frozen.token, abi: [{ type: 'constructor', inputs: [{ name: 'owner', type: 'address' }] }] } };
    const candidate = plan({ steps: [
      { id: 'plain', kind: 'deploy', contractId: 'token', args: { supply: '1' } },
      { id: 'hook', kind: 'deploy', contractId: 'hook', args: { owner: { $ref: { kind: 'step', stepId: 'plain' } } }, strategy: { kind: 'plugin', pluginId: 'hook' } },
    ] });
    const rejected = vi.fn(async () => { throw new Error('mine failed'); });
    const args = { client: { getTransactionCount: async () => 1 }, deploymentTypes: { prepare: rejected } as any };
    await buildChainPredictions(candidate, hookFrozen, 1, args);
    await buildChainPredictions(candidate, hookFrozen, 1, args);
    expect(rejected).toHaveBeenCalledTimes(2);

    const prepared = vi.fn(async (_pluginId: string, input: { initcode: `0x${string}` }) => ({ salt, predictedAddress: predictCreate2Address(salt, initcodeHashOf(input.initcode)), notes: [] }));
    const successful = { client: { getTransactionCount: async () => 1 }, deploymentTypes: { prepare: prepared } as any };
    await buildChainPredictions(candidate, hookFrozen, 1, successful);
    await buildChainPredictions(candidate, hookFrozen, 1, successful);
    expect(prepared).toHaveBeenCalledOnce();
    new DeploymentTypeService({ getProviders: async () => [], execute: vi.fn() as never }).invalidate();
    await buildChainPredictions(candidate, hookFrozen, 1, successful);
    expect(prepared).toHaveBeenCalledTimes(2);
  });

  describe('create3 through CreateX', () => {
    const runtime = (JSON.parse(readFileSync(new URL('./fixtures/createx-runtime.json', import.meta.url), 'utf8')) as { runtime: `0x${string}` }).runtime;
    const createX = { [CREATEX_ADDRESS.toLowerCase()]: runtime };
    const createXDeps = (code: Record<string, `0x${string}`>) => deps({
      createClient: vi.fn(() => ({ estimateGas: vi.fn(async () => 100n), getBalance: vi.fn(async () => 10_000n), estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })), getTransactionCount: vi.fn(async () => 0), getBlockNumber: vi.fn(async () => 1), getCode: vi.fn(async ({ address }: { address: string }) => code[address.toLowerCase()] ?? '0x') })),
      makeForkRunner: vi.fn(async () => undefined),
    });
    const salt = `${ADDRESS}00${'00'.repeat(10)}01` as const;
    const c3 = (stepSalt: `0x${string}` = salt) => plan({ steps: [{ id: 'deploy-token', kind: 'deploy', contractId: 'token', args: { supply: '1' }, strategy: { kind: 'create3', salt: stepSalt } }] });

    it('blocks when CreateX has no code on the chain', async () => {
      const result = await validatePlan(c3(), { '1': 'rpc-1' }, createXDeps({}));
      expect(result.report.chains['1'].create2).toMatchObject({ ok: false, blocking: true, code: 'CREATEX_MISSING' });
    });

    it('blocks when the code at the CreateX address is not CreateX', async () => {
      const result = await validatePlan(c3(), { '1': 'rpc-1' }, createXDeps({ [CREATEX_ADDRESS.toLowerCase()]: '0x6000' }));
      expect(result.report.chains['1'].create2).toMatchObject({ ok: false, code: 'CREATEX_MISMATCH' });
    });

    it('blocks a sender-bound salt that is not the step signer', async () => {
      const other = `0x${'22'.repeat(20)}00${'00'.repeat(10)}01` as const;
      const result = await validatePlan(c3(other), { '1': 'rpc-1' }, createXDeps(createX));
      expect(result.report.chains['1'].create2).toMatchObject({ ok: false, code: 'CREATE3_SALT_SENDER_MISMATCH' });
    });

    it('shows the signer-derived address and blocks when code already exists there', async () => {
      const predicted = predictCreate3Address(salt, ADDRESS, 1);
      const ready = await validatePlan(c3(), { '1': 'rpc-1' }, createXDeps(createX));
      expect(ready.report.chains['1'].create2).toMatchObject({ ok: true, message: 'CreateX and predicted addresses are ready', details: { predicted: { 'deploy-token': { predictedAddress: predicted } } } });
      const taken = await validatePlan(c3(), { '1': 'rpc-1' }, createXDeps({ ...createX, [predicted.toLowerCase()]: '0x6000' }));
      expect(taken.report.chains['1'].create2).toMatchObject({ ok: false, blocking: true, code: 'CREATE3_ADDRESS_OCCUPIED', details: { predictedAddress: predicted } });
      // An acknowledgement cannot clear it: the address says nothing about the code there.
      const acknowledged = c3();
      (acknowledged.steps[0] as { strategy: { acknowledgeDeployed?: unknown } }).strategy.acknowledgeDeployed = { '1': { predictedAddress: predicted, initcodeHash: `0x${'ab'.repeat(32)}` } };
      const stillTaken = await validatePlan(acknowledged, { '1': 'rpc-1' }, createXDeps({ ...createX, [predicted.toLowerCase()]: '0x6000' }));
      expect(stillTaken.report.chains['1'].create2).toMatchObject({ ok: false, code: 'CREATE3_ADDRESS_OCCUPIED' });
    });
  });

  it('preserves the precise static prediction failure instead of replacing it with snapshot unavailable', async () => {
    const getCode = vi.fn(async ({ address }: { address: string }) => address.toLowerCase() === CREATE2_PROXY_ADDRESS.toLowerCase() ? CREATE2_PROXY_RUNTIME_CODE : '0x');
    const result = await validatePlan(plan({ steps: [{ id: 'deploy-token', kind: 'deploy', contractId: 'token', args: { supply: '1' }, strategy: { kind: 'plugin', pluginId: 'hook' } }] }), { '1': 'rpc-1' }, deps({
      createClient: vi.fn(() => ({ estimateGas: vi.fn(async () => 100n), getBalance: vi.fn(async () => 10_000n), estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })), getTransactionCount: vi.fn(async () => 0), getBlockNumber: vi.fn(async () => 1), getCode })),
      makeForkRunner: vi.fn(async () => undefined),
    }));
    expect(result.report.chains['1'].create2).toMatchObject({ ok: false, code: 'CREATE2_PREDICTION_FAILED' });
    expect(result.report.chains['1'].create2?.message).toBe('No salt is available for Token');
  });

  it('keeps provisional prepare degradation informational and non-blocking', async () => {
    const hookFrozen: FrozenInputs = { ...frozen, hook: { ...frozen.token, abi: [{ type: 'constructor', inputs: [{ name: 'owner', type: 'address' }] }] } };
    const candidate = plan({
      contracts: [...plan().contracts, { ...plan().contracts[0], id: 'hook', contractName: 'Hook' }],
      steps: [
        { id: 'plain', kind: 'deploy', contractId: 'token', args: { supply: '1' } },
        { id: 'hook', kind: 'deploy', contractId: 'hook', args: { owner: { $ref: { kind: 'step', stepId: 'plain' } } }, strategy: { kind: 'plugin', pluginId: 'hook' } },
      ],
    });
    const getCode = vi.fn(async ({ address }: { address: string }) => address.toLowerCase() === CREATE2_PROXY_ADDRESS.toLowerCase() ? CREATE2_PROXY_RUNTIME_CODE : '0x');
    const result = await validatePlan(candidate, { '1': 'rpc-1' }, deps({
      freezeInputs: vi.fn(async () => hookFrozen),
      deploymentTypes: { prepare: vi.fn(async () => { throw new Error('bad flags'); }), list: vi.fn(async () => []), validate: vi.fn() },
      createClient: vi.fn(() => ({ estimateGas: vi.fn(async () => 100n), getBalance: vi.fn(async () => 10_000n), estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })), getTransactionCount: vi.fn(async () => 0), getBlockNumber: vi.fn(async () => 1), getCode })),
      makeForkRunner: vi.fn(async () => undefined),
    }));
    const checklist = result.report.chains['1'];
    expect(checklist.create2).toMatchObject({ ok: true, blocking: false, details: { provisionalSteps: [{ stepId: 'hook', degraded: 'bad flags' }] } });
    // Review shows the whole picture: the plain-create dependency appears as
    // a nonce-derived provisional entry alongside deterministic ones.
    const predicted = (checklist.create2?.details as { predicted: Record<string, { predictedAddress: string; provisional?: boolean; kind?: string }> }).predicted;
    expect(predicted['plain']).toMatchObject({ provisional: true, kind: 'create' });
    expect(predicted['plain'].predictedAddress).toMatch(/^0x[0-9a-f]{40}$/i);
    expect(checklist.estimation).toMatchObject({ ok: false, blocking: false });
    expect(checklist.simulation).toMatchObject({ ok: false, blocking: false });
    expect(checklist.balance).toMatchObject({ ok: false, blocking: false });
    expect(Object.entries(checklist).filter(([, item]) => item.blocking && !item.ok)).toEqual([]);
  });

  it('single-flights only byte-identical validation requests', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const freezeInputs = vi.fn(async () => {
      await blocked;
      return frozen;
    });
    const d = deps({
      freezeInputs,
      makeForkRunner: vi.fn(async () => undefined),
    });
    const first = validatePlan(plan(), { '1': 'rpc-1' }, d);
    const second = validatePlan(plan(), { '1': 'rpc-1' }, d);
    release();
    await Promise.all([first, second]);
    expect(freezeInputs).toHaveBeenCalledOnce();
  });

  it('does not let launch validation join an in-flight review book snapshot', async () => {
    let releaseReview!: () => void; const reviewMayFinish = new Promise<void>((resolve) => { releaseReview = resolve; });
    let firstCapture = true; let currentHash = 'a'.repeat(64);
    const resolveBookPointers = vi.fn(async (candidate: DeploymentPlan) => ({ plan: candidate, bookHashes: { local: currentHash } }));
    const captureBundles = vi.fn(async () => { if (firstCapture) { firstCapture = false; await reviewMayFinish; } return { token: { bundleHash: HASH } }; });
    const d = deps({ resolveBookPointers, captureBundles });
    const review = validatePlan(plan(), { '1': 'rpc-1' }, d);
    while (resolveBookPointers.mock.calls.length === 0) await Promise.resolve();
    currentHash = 'c'.repeat(64);
    const launch = await validatePlan(plan(), { '1': 'rpc-1' }, { ...d, launch: true });
    expect(launch.bookHashes).toEqual({ local: 'c'.repeat(64) });
    expect(resolveBookPointers).toHaveBeenCalledTimes(2);
    releaseReview();
    await expect(review).resolves.toMatchObject({ bookHashes: { local: 'a'.repeat(64) } });
  });

  it('freezes contract types once and passes that exact snapshot into input freezing', async () => {
    const snapshot = {};
    const freezeContractTypes = vi.fn(async () => snapshot);
    const freezeInputs = vi.fn(async (_profileId: string, _contracts: unknown[], contractTypes?: unknown) => {
      expect(contractTypes).toBe(snapshot);
      return frozen;
    });
    await validatePlan(plan(), { '1': 'rpc-1' }, deps({ freezeContractTypes, freezeInputs }));
    expect(freezeContractTypes).toHaveBeenCalledOnce();
    expect(freezeInputs).toHaveBeenCalledOnce();
  });

  it('validates the canonical proxy and returns create2 predictions without broadcasting', async () => {
    const getCode = vi.fn(async ({ address }: { address: string }) =>
      address.toLowerCase() === CREATE2_PROXY_ADDRESS.toLowerCase()
        ? CREATE2_PROXY_RUNTIME_CODE
        : '0x'
    );
    const result = await validatePlan(
      plan({
        steps: [
          {
            id: 'deploy-token',
            kind: 'deploy',
            contractId: 'token',
            args: { supply: '1' },
            strategy: { kind: 'create2', salt: `0x${'11'.repeat(32)}` },
          },
        ],
      }),
      { '1': 'rpc-1' },
      deps({
        createClient: vi.fn(() => ({
          estimateGas: vi.fn(async () => 100n),
          getBalance: vi.fn(async () => 10_000n),
          estimateFeesPerGas: vi.fn(async () => ({
            maxFeePerGas: 10n,
            maxPriorityFeePerGas: 1n,
          })),
          getCode,
        })),
      })
    );
    expect(result.report.chains['1'].create2).toMatchObject({ ok: true });
    expect(result.predicted?.['1']?.['deploy-token']?.predictedAddress).toMatch(
      /^0x[0-9a-f]{40}$/i
    );
    expect(getCode).toHaveBeenCalledWith({ address: CREATE2_PROXY_ADDRESS });
  });
  it('reports an unresolved signer only on the affected chain', async () => {
    const d = deps({
      listAccounts: vi.fn(async () => [
        { pluginId: 'key', name: 'Key', state: 'ok', accounts: [] },
      ]),
    });
    const result = await validatePlan(
      plan({ chains: [1, 2] }),
      { '1': 'rpc-1', '2': 'rpc-2' },
      d
    );
    expect(result.report.chains['1'].signers).toMatchObject({
      ok: false,
      blocking: true,
      code: 'SIGNER_ACCOUNT_NOT_FOUND',
    });
    expect(result.report.chains['2'].signers.ok).toBe(false);
  });

  it('names missing constructor args in details', async () => {
    const encodedStepId =
      'deploy-%2FUsers%2Fdaniel%2Fcontracts:foundry:out%2FToken.json:Token';
    const result = await validatePlan(
      plan({
        steps: [{ id: encodedStepId, kind: 'deploy', contractId: 'token' }],
      }),
      { '1': 'rpc-1' },
      deps()
    );
    expect(result.report.chains['1'].args).toMatchObject({
      ok: false,
      code: 'MISSING_ARGUMENT',
      message: 'Constructor arguments are missing for Token',
      details: { fields: ['supply'] },
    });
    expect(result.report.chains['1'].args.message).not.toContain('%2F');
  });

  it('aggregates balance requirements for steps sharing a signer', async () => {
    const d = deps({ getBalance: vi.fn(async () => 2_500n) });
    const result = await validatePlan(
      plan({
        steps: [
          {
            id: 'one',
            kind: 'deploy',
            contractId: 'token',
            args: { supply: '1' },
          },
          {
            id: 'two',
            kind: 'deploy',
            contractId: 'token',
            args: { supply: '2' },
          },
        ],
      }),
      { '1': 'rpc-1' },
      d
    );
    expect(result.report.chains['1'].balance).toMatchObject({
      ok: true,
      details: { requiredWei: '2400' },
    });
  });

  it('marks legacy fee support as a blocking checklist failure', async () => {
    const result = await validatePlan(
      plan(),
      { '1': 'rpc-1' },
      deps({
        estimateFeesPerGas: vi.fn(async () => {
          throw new Error('legacy');
        }),
      })
    );
    expect(result.report.chains['1'].rpc).toMatchObject({
      ok: false,
      blocking: true,
      code: 'LEGACY_FEES_UNSUPPORTED',
    });
  });

  it('still estimates a constructor when gasLimit is overridden', async () => {
    const encodedStepId =
      'deploy-%2FUsers%2Fdaniel%2Fcontracts:foundry:out%2FToken.json:Token';
    const estimateGas = vi.fn(async () => {
      throw new Error('constructor reverted');
    });
    const result = await validatePlan(
      plan({
        steps: [
          {
            id: encodedStepId,
            kind: 'deploy',
            contractId: 'token',
            args: { supply: '1' },
            gasOverrides: { gasLimit: '1' },
          },
        ],
      }),
      { '1': 'rpc-1' },
      deps({ estimateGas })
    );
    expect(estimateGas).toHaveBeenCalledOnce();
    expect(result.report.chains['1'].estimation).toMatchObject({
      ok: false,
      blocking: true,
      code: 'ESTIMATION_FAILED',
      message: 'Estimation failed at Token: constructor reverted',
    });
    expect(result.report.chains['1'].simulation?.message).toBe(
      'Simulation reverted at Token: constructor reverted'
    );
  });

  it('annotates stale blocks without blocking and persists stored-endpoint verification', async () => {
    const d = deps({
      verifyRpcEndpoint: vi.fn(async () => ({
        ok: true,
        reportedChainId: 1,
        chainIdMatch: true,
        blockAgeSeconds: 999,
        checkedAt: '2026-07-10T00:00:00.000Z',
      })),
    });
    const result = await validatePlan(plan(), { '1': 'rpc-1' }, d);
    expect(result.report.chains['1'].rpc).toMatchObject({
      ok: true,
      blocking: false,
      details: { blockAgeSeconds: 999 },
    });
    expect(d.updateVerification).toHaveBeenCalledOnce();
  });

  it('turns unlinked library references into an inputs failure', async () => {
    const result = await validatePlan(
      plan(),
      { '1': 'rpc-1' },
      deps({
        freezeInputs: vi.fn(async () => {
          throw Object.assign(new Error('link'), {
            code: 'LIBRARY_LINKING_UNSUPPORTED',
          });
        }),
      })
    );
    expect(result.report.chains['1'].inputs).toMatchObject({
      ok: false,
      blocking: true,
      code: 'LIBRARY_LINKING_UNSUPPORTED',
    });
  });

  it('passes linked runtime bytecode to deployment-type validation', async () => {
    const salt = `0x${'12'.repeat(32)}` as const;
    const deploy = { id: 'deploy-token', kind: 'deploy' as const, contractId: 'token', args: { supply: '1' }, libraries: { 'src/R.sol:R': { kind: 'address' as const, address: '0x0000000000000000000000000000000000000002' as const } } };
    const hash = initcodeHashOf(buildInitcode(deploy, frozen.token, 1, () => { throw new Error('unexpected'); }));
    const predictedAddress = predictCreate2Address(salt, hash);
    const validate = vi.fn(async () => ({ ok: true }));
    await validatePlan(plan({
      steps: [{ ...deploy, strategy: { kind: 'plugin', pluginId: 'hook', salt, prepared: { '1': { initcodeHash: hash, predictedAddress } } } }],
    }), { '1': 'rpc-1' }, deps({
      freezeInputs: vi.fn(async () => ({ token: { ...frozen.token, runtimeBytecode: `0x60${'zz'.repeat(20)}00`, runtimeBytecodeLinkReferences: { 'src/R.sol': { R: [{ start: 1, length: 20 }] } } } })),
      deploymentTypes: { list: vi.fn(async () => [{ pluginId: 'hook', label: 'Hook', description: 'Hook', params: [], validateSupported: true }]), validate },
      createClient: vi.fn(() => ({ estimateGas: vi.fn(async () => 100n), getBalance: vi.fn(async () => 10_000n), estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })), getCode: vi.fn(async ({ address }: { address: string }) => address.toLowerCase() === CREATE2_PROXY_ADDRESS.toLowerCase() ? CREATE2_PROXY_RUNTIME_CODE : '0x') })),
    }));
    expect(validate).toHaveBeenCalledWith('hook', expect.objectContaining({ runtimeBytecode: `0x60${'0000000000000000000000000000000000000002'}00` }));
  });

  it('keeps a bundle coherence failure as a non-blocking verification warning when nothing is selected', async () => {
    const result = await validatePlan(
      plan(),
      { '1': 'rpc-1' },
      deps({
        captureBundles: vi.fn(async () => ({
          token: { error: 'creation mismatch' },
        })),
      })
    );
    expect(result.report.chains['1'].verification).toMatchObject({
      ok: false,
      blocking: false,
      code: 'VERIFICATION_BUNDLE_UNAVAILABLE',
      message: expect.stringContaining('creation mismatch'),
      details: { contracts: [{ contractId: 'token', error: 'creation mismatch' }] },
    });
    expect(result.report.chains['1'].args.ok).toBe(true);
  });

  it('names a contract with no capture result at all', async () => {
    const result = await validatePlan(plan(), { '1': 'rpc-1' }, deps({ captureBundles: vi.fn(async () => ({})) }));
    expect(result.report.chains['1'].verification).toMatchObject({
      code: 'VERIFICATION_BUNDLE_UNAVAILABLE',
      message: 'Verification bundles are unavailable (Token: Bundle was not captured); no explorers are selected',
      details: { contracts: [{ contractId: 'token', contractName: 'Token', error: 'Bundle was not captured' }] },
    });
  });

  it('fails verification when selected explorers lack a captured bundle', async () => {
    const result = await validatePlan(
      plan(),
      { '1': 'rpc-1' },
      deps({
        explorerSelection: { '1': ['manual:one'] },
        captureBundles: vi.fn(async () => ({
          token: { error: 'creation mismatch' },
        })),
        resolveExplorers: vi.fn(async () => [
          {
            id: 'manual:one',
            chainId: 1,
            url: 'http://explorer.test',
            source: 'manual',
            verifierPluginId: 'etherscan',
            label: 'Test explorer',
          },
        ]),
      })
    );
    expect(result.report.chains['1'].verification).toMatchObject({
      ok: false,
      blocking: true,
      code: 'VERIFICATION_BUNDLE_UNAVAILABLE',
      message: expect.stringContaining('creation mismatch'),
      details: { contracts: [{ contractId: 'token', error: 'creation mismatch' }] },
    });
  });

  it('accepts a configured verifier when its grants cover network and secrets', async () => {
    const result = await validatePlan(
      plan(),
      { '1': 'rpc-1' },
      deps({
        explorerSelection: { '1': ['manual:one'] },
        resolveExplorers: vi.fn(async () => [
          {
            id: 'manual:one',
            chainId: 1,
            url: 'http://explorer.test',
            source: 'manual',
            verifierPluginId: 'custom-verifier',
            label: 'Test explorer',
          },
        ]),
        resolveVerifierTrust: vi.fn(async () => ({
          metadata: { configFields: [{ key: 'apiKey', secret: true }] },
          grant: {
            trust: 'trusted',
            net: true,
            repoWrite: false,
            secrets: ['apiKey'],
          },
        })),
      })
    );
    expect(result.report.chains['1'].verification).toMatchObject({ ok: true });
  });

  it('blocks a configured verifier without a network grant', async () => {
    const result = await validatePlan(
      plan(),
      { '1': 'rpc-1' },
      deps({
        explorerSelection: { '1': ['manual:one'] },
        resolveExplorers: vi.fn(async () => [
          {
            id: 'manual:one',
            chainId: 1,
            url: 'http://explorer.test',
            source: 'manual',
            verifierPluginId: 'custom-verifier',
            label: 'Test explorer',
          },
        ]),
        resolveVerifierTrust: vi.fn(async () => ({
          metadata: { configFields: [] },
          grant: {
            trust: 'trusted',
            net: false,
            repoWrite: false,
            secrets: [],
          },
        })),
      })
    );
    expect(result.report.chains['1'].verification).toMatchObject({
      ok: false,
      blocking: true,
      code: 'VERIFIER_TRUST_REQUIRED',
      message: 'Verifier custom-verifier is missing the net trust grant',
      details: { pluginId: 'custom-verifier', missingGrant: 'net' },
    });
  });

  it('blocks a verifier without every declared secret-field grant', async () => {
    const result = await validatePlan(
      plan(),
      { '1': 'rpc-1' },
      deps({
        explorerSelection: { '1': ['manual:one'] },
        resolveExplorers: vi.fn(async () => [
          {
            id: 'manual:one',
            chainId: 1,
            url: 'http://explorer.test',
            source: 'manual',
            verifierPluginId: 'custom-verifier',
            label: 'Test explorer',
          },
        ]),
        resolveVerifierTrust: vi.fn(async () => ({
          metadata: { configFields: [{ key: 'apiKey', secret: true }] },
          grant: { trust: 'trusted', net: true, repoWrite: false, secrets: [] },
        })),
      })
    );
    expect(result.report.chains['1'].verification).toMatchObject({
      ok: false,
      blocking: true,
      code: 'VERIFIER_TRUST_REQUIRED',
      message:
        'Verifier custom-verifier is missing trust grants for secret config fields: apiKey',
      details: { pluginId: 'custom-verifier', missingGrant: ['apiKey'] },
    });
  });

  it('accepts keyless sourcify with a network grant', async () => {
    const result = await validatePlan(
      plan(),
      { '1': 'rpc-1' },
      deps({
        explorerSelection: { '1': ['manual:one'] },
        resolveExplorers: vi.fn(async () => [
          {
            id: 'manual:one',
            chainId: 1,
            url: 'http://explorer.test',
            source: 'manual',
            verifierPluginId: 'sourcify',
            label: 'Sourcify',
          },
        ]),
        resolveVerifierTrust: vi.fn(async () => ({
          metadata: { configFields: [{ key: 'apiUrl', secret: false }] },
          grant: { trust: 'trusted', net: true, repoWrite: false, secrets: [] },
        })),
      })
    );
    expect(result.report.chains['1'].verification).toMatchObject({ ok: true });
  });

  it('adds run-level workflow/output items and blocks pinned artifact drift', async () => {
    const expected = 'a'.repeat(64);
    const pinned = plan({ contracts: [{ ...repoContract(), repoPathOrUrl: 'https://source.test/repo.git', pin: { url: 'https://source.test/repo.git', commit: 'c'.repeat(40) } }] });
    const workflow = {
      document: {
        schemaVersion: 1, description: undefined,
        sources: [{ id: 'token', repo: { url: 'https://source.test/repo.git', commit: 'c'.repeat(40) }, frameworkId: 'foundry', sourcePath: 'src/Token.sol', contractName: 'Token', artifactPath: 'out/Token.json', artifactHash: expected }],
        steps: [{ id: 'deploy-token', kind: 'deploy', contractId: 'token' }],
        defaultChains: undefined, requiredPlugins: [], outputs: { hooks: ['chronicles', 'missing'] },
      },
      binding: { repoPathOrUrl: '/workflow', name: 'release', docHash: 'e'.repeat(64), hooks: ['chronicles', 'missing'] },
    };
    const result = await validatePlan(pinned, { '1': 'rpc-1' }, deps({
      workflow,
      resolveHookStatus: vi.fn(async (id: string) => id === 'chronicles' ? 'ready' : 'missing'),
    }));
    expect(result.report.run?.workflow).toMatchObject({ ok: true, blocking: false });
    expect(result.report.run?.outputs).toMatchObject({ ok: false, blocking: false, code: 'WORKFLOW_HOOKS_UNAVAILABLE', details: { pluginIds: ['missing'] } });
    expect(result.report.chains['1'].inputs).toMatchObject({ ok: false, blocking: true, code: 'WORKFLOW_ARTIFACT_DRIFT', details: { drifts: [{ sourceId: 'token', expected, actual: HASH }] } });
  });

  it('renders portable credential-free pin labels and drops hostless file pins', async () => {
    const credentialed = 'https://user:secret@source.test/private/repo.git';
    const remotePlan = plan({ contracts: [{ ...repoContract(), repoPathOrUrl: credentialed, pin: { url: credentialed, commit: 'c'.repeat(40), ref: 'main', refKind: 'branch' } }] });
    const remote = await validatePlan(remotePlan, { '1': 'rpc-1' }, deps());
    expect(remote.report.chains['1'].inputs.details).toEqual({ pinned: [{ sourceId: 'token', pin: 'source.test/private/repo.git@main', commit: 'cccccccccccc' }] });
    expect(JSON.stringify(remote.report)).not.toContain('user:secret');

    const fileUrl = 'file:///Volumes/private/repo';
    const filePlan = plan({ contracts: [{ ...repoContract(), repoPathOrUrl: fileUrl, pin: { url: fileUrl, commit: 'd'.repeat(40) } }] });
    const file = await validatePlan(filePlan, { '1': 'rpc-1' }, deps());
    expect(file.report.chains['1'].inputs.details).toBeUndefined();
    expect(JSON.stringify(file.report)).not.toContain('Volumes');
  });

  it('honors only a fresh artifact-drift acknowledgement and re-blocks either stale side', async () => {
    const expected = 'a'.repeat(64);
    const pinned = plan({ contracts: [{ ...repoContract(), repoPathOrUrl: 'https://source.test/repo.git', pin: { url: 'https://source.test/repo.git', commit: 'c'.repeat(40) } }] });
    const document = {
      schemaVersion: 1, sources: [{ id: 'token', repo: { url: 'https://source.test/repo.git', commit: 'c'.repeat(40) }, frameworkId: 'foundry', sourcePath: 'src/Token.sol', contractName: 'Token', artifactPath: 'out/Token.json', artifactHash: expected }],
      steps: [{ id: 'deploy-token', kind: 'deploy', contractId: 'token' }], requiredPlugins: [], outputs: { hooks: [] },
    };
    const validate = (acknowledgeArtifactDrift: Record<string, { expected: string; actual: string }>) => validatePlan(pinned, { '1': 'rpc-1' }, deps({
      workflow: { document, binding: { repoPathOrUrl: '/workflow', name: 'release', docHash: 'e'.repeat(64), hooks: [], acknowledgeArtifactDrift } },
    }));
    await expect(validate({ token: { expected, actual: HASH } })).resolves.toMatchObject({ report: { chains: { '1': { inputs: { ok: true } } } } });
    for (const ack of [
      { token: { expected: 'f'.repeat(64), actual: HASH } },
      { token: { expected, actual: 'f'.repeat(64) } },
    ]) {
      const result = await validate(ack);
      expect(result.report.chains['1'].inputs).toMatchObject({ ok: false, blocking: true, code: 'WORKFLOW_ARTIFACT_DRIFT' });
    }
  });
});

describe('storageSlotChanges', () => {
  it('rebuilds the schedule and delegates the requested step to a fork fake', async () => {
    const trace = vi.fn(async () => ({ storage: { [ADDRESS]: [] } }));
    const runner = { run: vi.fn(), storageSlotChanges: trace };
    const makeForkRunner = vi.fn(async () => runner);
    const getTransactionCount = vi.fn(async () => 0);
    await expect(storageSlotChanges(plan(), { '1': 'rpc-1' }, 1, 'deploy-token', 123, {
      freezeContractTypes: vi.fn(async () => ({})),
      freezeInputs: vi.fn(async () => frozen),
      resolveRpcEndpoint: vi.fn(async () => ({ id: 'rpc-1', url: 'https://rpc.example/secret' })),
      listAccounts: vi.fn(async () => [{ pluginId: 'key', name: 'Key', state: 'ok', accounts: [{ id: 'account', address: ADDRESS }] }]),
      createClient: vi.fn(() => ({ estimateGas: async () => 0n, getBalance: async () => 0n, estimateFeesPerGas: async () => ({}), getTransactionCount, getCode: async () => '0x' as `0x${string}` })),
      deploymentTypes: { prepare: vi.fn(), list: vi.fn(), validate: vi.fn() },
      makeForkRunner,
    })).resolves.toEqual({ storage: { [ADDRESS]: [] } });
    expect(makeForkRunner).toHaveBeenCalledWith(expect.objectContaining({ forkBlockNumber: 123 }));
    expect(getTransactionCount).toHaveBeenCalledWith(expect.objectContaining({ blockNumber: 123n }));
    expect(trace).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ stepId: 'deploy-token' })]), 'deploy-token');
  });

  // The storage trace took the draft plan as is, so a book call target failed
  // with BOOK_TARGET_UNRESOLVED and a handover review never loaded its storage.
  it('resolves book pointers with the workflow binding before building the schedule', async () => {
    const target = '0x00000000000000000000000000000000000000aa' as const;
    const trace = vi.fn(async () => ({ storage: {} }));
    const draft = plan();
    draft.steps.push({ id: 'pause', kind: 'call', target: { kind: 'book', name: 'safe' }, signature: 'pause()' });
    const binding = { repoPathOrUrl: '/repo' };
    const resolveBookPointers = vi.fn(async (candidate: DeploymentPlan) => {
      const resolved = globalThis.structuredClone(candidate);
      const call = resolved.steps.find((step) => step.id === 'pause')!;
      if (call.kind === 'call') call.target = { kind: 'address', address: target };
      return { plan: resolved };
    });
    await expect(storageSlotChanges(draft, { '1': 'rpc-1' }, 1, 'pause', undefined, {
      profileId: 'p1',
      bookBinding: binding,
      resolveBookPointers,
      freezeContractTypes: vi.fn(async () => ({})),
      freezeInputs: vi.fn(async () => frozen),
      resolveRpcEndpoint: vi.fn(async () => ({ id: 'rpc-1', url: 'https://rpc.example/secret' })),
      listAccounts: vi.fn(async () => [{ pluginId: 'key', name: 'Key', state: 'ok', accounts: [{ id: 'account', address: ADDRESS }] }]),
      createClient: vi.fn(() => ({ estimateGas: async () => 0n, getBalance: async () => 0n, estimateFeesPerGas: async () => ({}), getTransactionCount: async () => 0, getCode: async () => '0x' as `0x${string}` })),
      deploymentTypes: { prepare: vi.fn(), list: vi.fn(), validate: vi.fn() },
      makeForkRunner: vi.fn(async () => ({ run: vi.fn(), storageSlotChanges: trace })),
    } as never)).resolves.toEqual({ storage: {} });
    expect(resolveBookPointers).toHaveBeenCalledWith(draft, frozen, 'p1', binding);
    expect(trace).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ stepId: 'pause', to: target })]), 'pause');
  });

  // The replay sends the steps up to the traced one; a later step naming an
  // unresolved book entry is not part of it and must not block the trace.
  it('resolves book pointers only for the steps the replay sends', async () => {
    const trace = vi.fn(async () => ({ storage: {} }));
    const draft = plan();
    draft.steps.push({ id: 'later', kind: 'call', target: { kind: 'book', name: 'missing' }, signature: 'pause()' });
    const resolveBookPointers = vi.fn(async (candidate: DeploymentPlan) => ({ plan: candidate }));
    await expect(storageSlotChanges(draft, { '1': 'rpc-1' }, 1, 'deploy-token', undefined, {
      profileId: 'p1',
      resolveBookPointers,
      freezeContractTypes: vi.fn(async () => ({})),
      freezeInputs: vi.fn(async () => frozen),
      resolveRpcEndpoint: vi.fn(async () => ({ id: 'rpc-1', url: 'https://rpc.example/secret' })),
      listAccounts: vi.fn(async () => [{ pluginId: 'key', name: 'Key', state: 'ok', accounts: [{ id: 'account', address: ADDRESS }] }]),
      createClient: vi.fn(() => ({ estimateGas: async () => 0n, getBalance: async () => 0n, estimateFeesPerGas: async () => ({}), getTransactionCount: async () => 0, getCode: async () => '0x' as `0x${string}` })),
      deploymentTypes: { prepare: vi.fn(), list: vi.fn(), validate: vi.fn() },
      makeForkRunner: vi.fn(async () => ({ run: vi.fn(), storageSlotChanges: trace })),
    } as never)).resolves.toEqual({ storage: {} });
    expect(resolveBookPointers.mock.calls[0]![0].steps.map((step) => step.id)).toEqual(['deploy-token']);
  });
});
