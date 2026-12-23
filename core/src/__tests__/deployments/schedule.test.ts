import { describe, expect, it } from 'vitest';
import type { DeploymentPlan, FrozenInputs } from '@ignite/api';
import { concatHex, encodeAbiParameters, getContractAddress, keccak256, toFunctionSelector } from 'viem';
import { CREATE2_PROXY_ADDRESS, CREATEX_ADDRESS } from '@ignite/api';
import { buildChainPredictions, buildRuntimeCode, buildSchedule, computeCreateAddresses, predictPlanAddresses } from '../../deployments/schedule.js';
import { dynamicDeterministicStepIds } from '../../deployments/resolver.js';
import { create3Calldata } from '../../deployments/create3.js';
import { predictCreate2Address } from '../../deployments/create2.js';

const from = '0x0000000000000000000000000000000000000001' as const;
const plan: DeploymentPlan = { schemaVersion: 1, contracts: [{ id: 'c', repoPathOrUrl: '/repo', frameworkId: 'f', artifactPath: 'x', contractName: 'C', sourcePath: 'C.sol' }], chains: [1], signers: { global: { pluginId: 'p', accountId: 'a', address: from } }, steps: [{ id: 'create', kind: 'deploy', contractId: 'c' }] };
const frozen: FrozenInputs = { c: { abi: [], creationBytecode: '0x6000', compiler: { pluginId: 'f', version: '1', settingsHash: 'a'.repeat(64) }, artifactHash: 'a'.repeat(64), repoDirty: false } };

describe('execution schedule', () => {
  it('pre-computes plain-create addresses before encoding the schedule', () => {
    const addresses = computeCreateAddresses(plan, frozen, 1, new Map([['create', from]]), new Map([[from, 7]]));
    const entries = buildSchedule(plan, frozen, 1, { signers: new Map([['create', from]]), createAddresses: addresses });
    expect(addresses.get('create')).toMatch(/^0x[0-9a-f]{40}$/i);
    expect(entries).toMatchObject([{ stepId: 'create', kind: 'tx', from, to: null, address: addresses.get('create') }]);
  });

  it('advances the signer nonce for every scheduled tx, not only plain creates', () => {
    // create (nonce 7) -> call (nonce 8) -> create (nonce 9): the second
    // create's address must derive from nonce 9, or simulation-time pointer
    // resolution diverges from what actually executes.
    const mixed: DeploymentPlan = {
      ...plan,
      contracts: [...plan.contracts, { id: 'c2', repoPathOrUrl: '/repo', frameworkId: 'f', artifactPath: 'y', contractName: 'D', sourcePath: 'D.sol' }],
      steps: [
        { id: 'first', kind: 'deploy', contractId: 'c' },
        { id: 'ping', kind: 'call', target: { kind: 'step', stepId: 'first' }, signature: 'ping()', payable: false },
        { id: 'second', kind: 'deploy', contractId: 'c2' },
      ],
    };
    const mixedFrozen: FrozenInputs = { ...frozen, c2: frozen.c };
    const signers = new Map<string, `0x${string}`>([['first', from], ['ping', from], ['second', from]]);
    const addresses = computeCreateAddresses(mixed, mixedFrozen, 1, signers, new Map([[from, 7]]));
    expect(addresses.get('first')).toBe(getContractAddress({ from, nonce: 7n }));
    expect(addresses.get('second')).toBe(getContractAddress({ from, nonce: 9n }));
  });

  it('skipped-existing steps consume no nonce', () => {
    const addresses = computeCreateAddresses(plan, frozen, 1, new Map([['create', from]]), new Map([[from, 3]]), new Set(['create']));
    expect(addresses.size).toBe(0);
  });

  it('call entries send raw data verbatim and ABI-encode signature calls', () => {
    const data = `0x${'11'.repeat(32)}6000` as const;
    const calls: DeploymentPlan = { ...plan, steps: [
      { id: 'create', kind: 'deploy', contractId: 'c' },
      { id: 'raw', kind: 'call', target: { kind: 'address', address: CREATE2_PROXY_ADDRESS }, data },
      { id: 'ping', kind: 'call', target: { kind: 'address', address: from }, signature: 'ping()' },
      { id: 'empty', kind: 'call', target: { kind: 'address', address: from } },
    ] };
    const signers = new Map<string, `0x${string}`>([['create', from], ['raw', from], ['ping', from], ['empty', from]]);
    const entries = buildSchedule(calls, frozen, 1, { signers, createAddresses: computeCreateAddresses(calls, frozen, 1, signers, new Map([[from, 0]])) });
    expect(entries[1]).toMatchObject({ stepId: 'raw', kind: 'tx', to: CREATE2_PROXY_ADDRESS, data });
    expect(entries[2]).toMatchObject({ stepId: 'ping', data: toFunctionSelector('ping()') });
    expect(entries[3]).toMatchObject({ stepId: 'empty', data: '0x' });
  });

  describe('create2 call steps', () => {
    // Fixed initcode whose constructor takes one address, like the legacy
    // v2 Factory initcode taking feeToSetter.
    const salt = `0x${'00'.repeat(32)}` as const;
    const initcode = '0x6000' as const;
    const owner = '0x1111111111111111111111111111111111111111' as const;
    const other = '0x2222222222222222222222222222222222222222' as const;
    const create2Plan = (feeToSetter: unknown): DeploymentPlan => ({ ...plan, steps: [
      { id: 'v2', kind: 'call', target: { kind: 'address', address: CREATE2_PROXY_ADDRESS }, create2: { salt, initcode, inputs: [{ name: 'feeToSetter', type: 'address' }] }, args: { feeToSetter } },
      { id: 'router', kind: 'call', target: { kind: 'address', address: from }, signature: 'setFactory(address factory)', args: { factory: { $ref: { kind: 'step', stepId: 'v2' } } } },
    ] });
    const signers = new Map<string, `0x${string}`>([['v2', from], ['router', from]]);
    const expected = (feeToSetter: `0x${string}`) => {
      const full = concatHex([initcode, encodeAbiParameters([{ type: 'address' }], [feeToSetter])]);
      return { full, address: predictCreate2Address(salt, keccak256(full) as `0x${string}`) };
    };

    it('sends salt, initcode and the ABI-encoded args, and predicts the created address', () => {
      const entries = buildSchedule(create2Plan(owner), frozen, 1, { signers });
      const { full, address } = expected(owner);
      expect(entries[0]).toMatchObject({ stepId: 'v2', kind: 'tx', to: CREATE2_PROXY_ADDRESS, data: concatHex([salt, full]), predictedAddress: address });
    });

    it('gives a different address for a different feeToSetter', () => {
      const a = predictPlanAddresses(create2Plan(owner), frozen, 1).v2!.predictedAddress;
      const b = predictPlanAddresses(create2Plan(other), frozen, 1).v2!.predictedAddress;
      expect(a).toBe(expected(owner).address);
      expect(b).toBe(expected(other).address);
      expect(a).not.toBe(b);
    });

    it('lets a later step $ref the created address', () => {
      const entries = buildSchedule(create2Plan(owner), frozen, 1, { signers });
      const factory = expected(owner).address.slice(2).toLowerCase();
      expect((entries[1]!.data as string).toLowerCase()).toContain(factory);
    });

    it('create mode sends initcode and args with no to at the nonce-derived address, and advances the nonce', () => {
      const createPlan: DeploymentPlan = { ...plan, steps: [
        { id: 'first', kind: 'deploy', contractId: 'c' },
        { id: 'v2', kind: 'call', target: { kind: 'address', address: CREATE2_PROXY_ADDRESS }, create2: { mode: 'create', initcode, inputs: [{ name: 'feeToSetter', type: 'address' }] }, args: { feeToSetter: owner } },
        { id: 'after', kind: 'deploy', contractId: 'c' },
        { id: 'router', kind: 'call', target: { kind: 'address', address: from }, signature: 'setFactory(address factory)', args: { factory: { $ref: { kind: 'step', stepId: 'v2' } } } },
      ] };
      const createSigners = new Map<string, `0x${string}`>([['first', from], ['v2', from], ['after', from], ['router', from]]);
      const creates = computeCreateAddresses(createPlan, frozen, 1, createSigners, new Map([[from, 5]]));
      const v2Address = getContractAddress({ from, nonce: 6n });
      expect(creates.get('first')).toBe(getContractAddress({ from, nonce: 5n }));
      expect(creates.get('v2')).toBe(v2Address);
      expect(creates.get('after')).toBe(getContractAddress({ from, nonce: 7n }));
      expect(predictPlanAddresses(createPlan, frozen, 1).v2).toBeUndefined();
      const entries = buildSchedule(createPlan, frozen, 1, { signers: createSigners, createAddresses: creates });
      expect(entries[1]).toMatchObject({ stepId: 'v2', kind: 'tx', to: null, data: expected(owner).full, address: v2Address });
      expect(entries[1]).not.toHaveProperty('predictedAddress');
      expect((entries[3]!.data as string).toLowerCase()).toContain(v2Address.slice(2).toLowerCase());
    });

    // A create2 step whose args point at a nonce-derived address cannot be
    // predicted up front; both shapes below once failed the whole chain.
    it('predicts a create2 deploy that points at a create-mode raw step only during the run', async () => {
      const shape: DeploymentPlan = { ...plan, contracts: plan.contracts, steps: [
        { id: 'factory', kind: 'call', target: { kind: 'address', address: CREATE2_PROXY_ADDRESS }, create2: { mode: 'create', initcode, inputs: [{ name: 'feeToSetter', type: 'address' }] }, args: { feeToSetter: owner } },
        { id: 'router', kind: 'deploy', contractId: 'r', strategy: { kind: 'create2', salt }, args: { factory: { $ref: { kind: 'step', stepId: 'factory' } } } },
      ] };
      const routerFrozen: FrozenInputs = { ...frozen, r: { ...frozen.c, abi: [{ type: 'constructor', inputs: [{ name: 'factory', type: 'address' }] }] } };
      expect(dynamicDeterministicStepIds(shape, 1)).toEqual(new Set(['router']));
      expect(predictPlanAddresses(shape, routerFrozen, 1)).toEqual({});
      const snapshot = await buildChainPredictions(shape, routerFrozen, 1, { client: { getTransactionCount: async () => 4 }, signers: new Map([['factory', from], ['router', from]]) });
      const factory = getContractAddress({ from, nonce: 4n });
      const routerCode = concatHex(['0x6000', encodeAbiParameters([{ type: 'address' }], [factory])]);
      expect(snapshot.entries.router).toMatchObject({ provisional: true, predictedAddress: predictCreate2Address(salt, keccak256(routerCode) as `0x${string}`) });
    });

    it('predicts a raw initcode step that points at an earlier plain create only during the run', async () => {
      const shape: DeploymentPlan = { ...plan, steps: [
        { id: 'first', kind: 'deploy', contractId: 'c' },
        { id: 'v2', kind: 'call', target: { kind: 'address', address: CREATE2_PROXY_ADDRESS }, create2: { salt, initcode, inputs: [{ name: 'feeToSetter', type: 'address' }] }, args: { feeToSetter: { $ref: { kind: 'step', stepId: 'first' } } } },
      ] };
      expect(dynamicDeterministicStepIds(shape, 1)).toEqual(new Set(['v2']));
      expect(predictPlanAddresses(shape, frozen, 1)).toEqual({});
      const snapshot = await buildChainPredictions(shape, frozen, 1, { client: { getTransactionCount: async () => 2 }, signers: new Map([['first', from], ['v2', from]]) });
      const first = getContractAddress({ from, nonce: 2n });
      expect(snapshot.entries.v2).toMatchObject({ provisional: true, predictedAddress: expected(first).address });
    });

    it('predicts a raw initcode step that points at an earlier create-mode raw step only during the run', () => {
      const shape: DeploymentPlan = { ...plan, steps: [
        { id: 'first', kind: 'call', target: { kind: 'address', address: CREATE2_PROXY_ADDRESS }, create2: { mode: 'create', initcode } },
        { id: 'v2', kind: 'call', target: { kind: 'address', address: CREATE2_PROXY_ADDRESS }, create2: { salt, initcode, inputs: [{ name: 'feeToSetter', type: 'address' }] }, args: { feeToSetter: { $ref: { kind: 'step', stepId: 'first' } } } },
      ] };
      expect(dynamicDeterministicStepIds(shape, 1)).toEqual(new Set(['v2']));
      expect(predictPlanAddresses(shape, frozen, 1)).toEqual({});
    });

    it('fails loudly when an input has no argument', () => {
      const missing: DeploymentPlan = { ...plan, steps: [{ id: 'v2', kind: 'call', target: { kind: 'address', address: CREATE2_PROXY_ADDRESS }, create2: { salt, initcode, inputs: [{ name: 'feeToSetter', type: 'address' }] } }] };
      expect(() => buildSchedule(missing, frozen, 1, { signers })).toThrow(/missing argument feeToSetter/);
    });
  });

  it('create2 tx entries target the canonical proxy', () => {
    const salt = `0x${'11'.repeat(32)}` as const;
    const c2plan: DeploymentPlan = { ...plan, steps: [{ id: 'create', kind: 'deploy', contractId: 'c', strategy: { kind: 'create2', salt } }] };
    const [entry] = buildSchedule(c2plan, frozen, 1, { signers: new Map([['create', from]]) });
    expect(entry).toMatchObject({ kind: 'tx', to: CREATE2_PROXY_ADDRESS });
    expect(entry.predictedAddress).toMatch(/^0x[0-9a-f]{40}$/i);
  });

  it('create3 tx entries call CreateX deployCreate3 and predict from the signer', () => {
    const signer = '0x2179a60856E37dfeAacA0ab043B931fE224b27B6' as const;
    const salt = '0x2179a60856e37dfeaaca0ab043b931fe224b27b6008dcec3df9aa80101000000' as const;
    const c3plan: DeploymentPlan = { ...plan, signers: { global: { pluginId: 'p', accountId: 'a', address: signer } }, steps: [{ id: 'create', kind: 'deploy', contractId: 'c', strategy: { kind: 'create3', salt } }] };
    const [entry] = buildSchedule(c3plan, frozen, 43114, { signers: new Map([['create', signer]]) });
    expect(entry).toMatchObject({ kind: 'tx', to: CREATEX_ADDRESS, data: create3Calldata(salt, '0x6000'), predictedAddress: '0x00000000658BB5363E5Fba7cA0b86AF6557B50cB' });
  });

  it('create3 predictions reject a sender-bound salt for a different signer', () => {
    const salt = '0x2179a60856e37dfeaaca0ab043b931fe224b27b6008dcec3df9aa80101000000' as const;
    const c3plan: DeploymentPlan = { ...plan, steps: [{ id: 'create', kind: 'deploy', contractId: 'c', strategy: { kind: 'create3', salt } }] };
    expect(() => predictPlanAddresses(c3plan, frozen, 1)).toThrow(expect.objectContaining({ code: 'CREATE3_SALT_SENDER_MISMATCH' }));
  });

  it('builds runtime code per chain without leaking creation-only library bindings', () => {
    const step = { id: 'create', kind: 'deploy' as const, contractId: 'c', libraries: { 'src/R.sol:R': { kind: 'address' as const, address: '0x0000000000000000000000000000000000000002' as const }, 'src/C.sol:C': { kind: 'address' as const, address: '0x0000000000000000000000000000000000000003' as const } } };
    const refs = { 'src/R.sol': { R: [{ start: 1, length: 20 }] } };
    const linked: FrozenInputs['c'] = { ...frozen.c, runtimeBytecode: `0x60${'zz'.repeat(20)}00`, runtimeBytecodeLinkReferences: refs };
    expect(buildRuntimeCode(step, linked, 1, () => { throw new Error('unexpected'); })).toBe(`0x60${'0000000000000000000000000000000000000002'}00`);
    expect(buildRuntimeCode(step, { ...linked, runtimeBytecode: undefined }, 1, () => { throw new Error('unexpected'); })).toBeUndefined();
    expect(buildRuntimeCode(step, { ...linked, runtimeBytecode: '0x6000', runtimeBytecodeLinkReferences: undefined }, 1, () => { throw new Error('unexpected'); })).toBe('0x6000');
    expect(buildRuntimeCode({ ...step, libraries: {} }, linked, 1, () => { throw new Error('unexpected'); })).toBeUndefined();
  });
});
