import { describe, expect, it, vi } from 'vitest';
import type { DeploymentPlan, FrozenInputs } from '@ignite/api';
import { resolveBookPointers } from '../../addressBook/BookResolver.js';

const address = '0x1234567890AbcdEF1234567890aBcdef12345678' as const;
const hash = 'a'.repeat(64);

function plan(value: unknown): DeploymentPlan {
  return {
    schemaVersion: 1,
    contracts: [
      {
        id: 'contract',
        repoPathOrUrl: '/repo',
        frameworkId: 'foundry',
        artifactPath: 'Counter.json',
        contractName: 'Counter',
        sourcePath: 'src/Counter.sol',
      },
    ],
    steps: [
      {
        id: 'deploy',
        kind: 'deploy',
        contractId: 'contract',
        args: { recipient: value },
      },
    ],
    chains: [1, 10],
    signers: {},
  };
}

const frozen: FrozenInputs = {
  contract: {
    abi: [{ type: 'constructor', inputs: [{ name: 'recipient', type: 'address' }] }],
    creationBytecode: '0x00',
    compiler: { pluginId: 'foundry', version: '1', settingsHash: hash },
    artifactHash: hash,
    repoDirty: false,
  },
};

const books = {
  contextual: async (_profileId: string, _workflow?: { repoPathOrUrl: string }) => ({
    source: 'local' as const,
    sourceKey: 'local',
    bookHash: hash,
    file: {
      schemaVersion: 1 as const,
      entries: [
        {
          name: 'treasury',
          perChain: {
            '1': address,
            '10': '0x876543210fedCBA9876543210fEdcba987654321' as const,
          },
        },
      ],
    },
  }),
};

describe('book pointer resolution', () => {
  it('freezes a distinct per-chain literal and records provenance', async () => {
    const result = await resolveBookPointers(plan({ $book: { name: 'treasury' } }), frozen, 'profile', undefined, { books });
    expect(result.plan.steps[0]).toMatchObject({
      args: {},
      argsPerChain: {
        '1': { recipient: address },
        '10': { recipient: '0x876543210FedCBa9876543210fedcBA987654321' },
      },
    });
    expect(result.bookResolutions?.['1']?.[0]).toMatchObject({
      entry: 'treasury',
      source: 'local',
      bookHash: hash,
    });
  });

  it('rejects a pointer outside an address ABI position with its path', async () => {
    const numericFrozen = {
      contract: {
        ...frozen.contract,
        abi: [
          {
            type: 'constructor',
            inputs: [{ name: 'recipient', type: 'uint256' }],
          },
        ],
      },
    } as FrozenInputs;
    await expect(resolveBookPointers(plan({ $book: { name: 'treasury' } }), numericFrozen, 'profile', undefined, { books })).rejects.toMatchObject({
      code: 'BOOK_POINTER_INVALID_POSITION',
      details: { stepId: 'deploy', argPath: 'args.recipient' },
    });
  });

  it('does not require a global pointer on a chain masked by an argument override', async () => {
    const masked = plan({ $book: { name: 'treasury' } });
    masked.steps[0]!.argsPerChain = {
      '10': { recipient: '0x9999999999999999999999999999999999999999' },
    };
    const oneChainBook = {
      contextual: async () => ({
        source: 'local' as const,
        sourceKey: 'local',
        bookHash: hash,
        file: {
          schemaVersion: 1 as const,
          entries: [{ name: 'treasury', perChain: { '1': address } }],
        },
      }),
    };
    const result = await resolveBookPointers(masked, frozen, 'profile', undefined, { books: oneChainBook });
    expect(result.plan.steps[0]).toMatchObject({
      argsPerChain: {
        '1': { recipient: address },
        '10': { recipient: '0x9999999999999999999999999999999999999999' },
      },
    });
    expect(result.bookResolutions).toEqual({
      '1': [
        expect.objectContaining({
          entry: 'treasury',
          argPath: 'args.recipient',
        }),
      ],
    });
  });

  it('does not read a malformed contextual book when every selected chain masks the pointer', async () => {
    const masked = plan({ $book: { name: 'treasury' } });
    masked.steps[0]!.argsPerChain = { '1': { recipient: '0x1111111111111111111111111111111111111111' }, '10': { recipient: '0x2222222222222222222222222222222222222222' } };
    const contextual = vi.fn(async () => { throw new Error('malformed contextual book'); });
    const result = await resolveBookPointers(masked, frozen, 'profile', undefined, { books: { contextual } });
    expect(contextual).not.toHaveBeenCalled();
    expect(JSON.stringify(result.plan)).not.toContain('$book');
    expect(result.plan.steps[0]).toMatchObject({ argsPerChain: masked.steps[0]!.argsPerChain });
  });

  it('removes direct array-element pointers from the frozen plan', async () => {
    const arrayPlan = plan([{ $book: { name: 'treasury' } }]);
    const arrayFrozen = { contract: { ...frozen.contract, abi: [{ type: 'constructor', inputs: [{ name: 'recipient', type: 'address[]' }] }] } } as FrozenInputs;
    const result = await resolveBookPointers(arrayPlan, arrayFrozen, 'profile', undefined, { books });
    expect(JSON.stringify(result.plan)).not.toContain('$book');
    expect(result.plan.steps[0]).toMatchObject({ args: { recipient: [] }, argsPerChain: { '1': { recipient: [address] }, '10': { recipient: ['0x876543210FedCBa9876543210fedcBA987654321'] } } });
  });

  it('rejects a strict pointer with extra keys at the exact argument path', async () => {
    await expect(resolveBookPointers(plan({ $book: { name: 'treasury' }, extra: true }), frozen, 'profile', undefined, { books })).rejects.toMatchObject({
      code: 'BOOK_POINTER_INVALID',
      details: { stepId: 'deploy', argPath: 'args.recipient' },
    });
  });

  // Review item: a $book pointer inside $encode used to force eager encoding
  // at validation time, so a sibling $ref (only resolvable at run time) hit
  // the ABI encoder unresolved and failed with ARG_TYPE_MISMATCH.
  it('substitutes $book inside $encode and keeps sibling $ref for the run', async () => {
    const proxyPlan: DeploymentPlan = {
      schemaVersion: 1,
      contracts: [
        { id: 'proxy', repoPathOrUrl: '/repo', frameworkId: 'foundry', artifactPath: 'Proxy.json', contractName: 'Proxy', sourcePath: 'src/Proxy.sol' },
        { id: 'impl', repoPathOrUrl: '/repo', frameworkId: 'foundry', artifactPath: 'Impl.json', contractName: 'Impl', sourcePath: 'src/Impl.sol' },
      ],
      steps: [
        { id: 'impl', kind: 'deploy', contractId: 'impl' },
        {
          id: 'proxy',
          kind: 'deploy',
          contractId: 'proxy',
          args: {
            data: {
              $encode: {
                contractId: 'impl',
                fn: 'initialize(address,address)',
                args: { owner: { $book: { name: 'treasury' } }, peer: { $ref: { kind: 'step', stepId: 'impl' } } },
              },
            },
          },
        },
      ],
      chains: [1, 10],
      signers: {},
    };
    const proxyFrozen: FrozenInputs = {
      proxy: { ...frozen.contract!, abi: [{ type: 'constructor', inputs: [{ name: 'data', type: 'bytes' }] }] },
      impl: {
        ...frozen.contract!,
        abi: [{ type: 'function', name: 'initialize', stateMutability: 'nonpayable', outputs: [], inputs: [{ name: 'owner', type: 'address' }, { name: 'peer', type: 'address' }] }],
      },
    };
    const result = await resolveBookPointers(proxyPlan, proxyFrozen, 'profile', undefined, { books });
    const proxy = result.plan.steps[1]!;
    // Addresses compare case-insensitively: the resolver returns EIP-55
    // checksummed values and the chain-10 fixture is not checksummed.
    for (const [chainId, owner] of [['1', address], ['10', '0x876543210fedCBA9876543210fEdcba987654321']] as const) {
      const data = proxy.argsPerChain?.[chainId]?.data as { $encode: { contractId: string; fn: string; args: { owner: string; peer: unknown } } };
      expect(data.$encode.contractId).toBe('impl');
      expect(data.$encode.fn).toBe('initialize(address,address)');
      expect(data.$encode.args.owner.toLowerCase()).toBe(owner.toLowerCase());
      expect(data.$encode.args.peer).toEqual({ $ref: { kind: 'step', stepId: 'impl' } });
    }
    expect(result.bookResolutions?.['1']).toEqual([
      expect.objectContaining({ stepId: 'proxy', argPath: 'args.data.$encode.owner', entry: 'treasury', address }),
    ]);
  });

  it('resolves $book in the args of a raw initcode step into its create2 inputs', async () => {
    const raw: DeploymentPlan = {
      ...plan(address),
      steps: [{
        id: 'factory',
        kind: 'call',
        target: { kind: 'address', address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' },
        create2: { salt: `0x${'0'.repeat(64)}`, initcode: '0x6000', inputs: [{ name: 'feeToSetter', type: 'address' }] },
        args: { feeToSetter: { $book: { name: 'treasury' } } },
      }],
    };
    const result = await resolveBookPointers(raw, frozen, 'profile', undefined, { books });
    const step = result.plan.steps[0]!;
    expect(step.argsPerChain?.['1']).toEqual({ feeToSetter: address });
    expect((step.argsPerChain?.['10'] as { feeToSetter: string }).feeToSetter.toLowerCase()).toBe('0x876543210fedcba9876543210fedcba987654321');
    expect(result.bookResolutions?.['1']).toContainEqual(expect.objectContaining({ stepId: 'factory', argPath: 'args.feeToSetter', entry: 'treasury' }));
  });

  // Handover calls target contracts that already exist; a book target names
  // them per chain instead of a placeholder deploy step.
  describe('book call targets', () => {
    const owner = '0x2222222222222222222222222222222222222222' as const;
    const handover = (): DeploymentPlan => ({
      ...plan(address),
      steps: [
        ...plan(address).steps,
        { id: 'handover', kind: 'call', target: { kind: 'book', name: 'treasury' }, signature: 'transferOwnership(address)', args: { arg0: owner } },
      ],
    });

    it('freezes the target to each chain\'s entry address and records provenance', async () => {
      const result = await resolveBookPointers(handover(), frozen, 'profile', undefined, { books });
      const step = result.plan.steps[1]!;
      if (step.kind !== 'call') throw new Error('expected a call step');
      expect(step.target).toEqual({ kind: 'address', address });
      // Compared case-insensitively: the chain-10 fixture is not checksummed.
      const lower = (target?: { kind: string; address?: string }) => ({ kind: target?.kind, address: target?.address?.toLowerCase() });
      expect(lower(step.targetPerChain?.['1'])).toEqual({ kind: 'address', address: address.toLowerCase() });
      expect(lower(step.targetPerChain?.['10'])).toEqual({ kind: 'address', address: '0x876543210fedcba9876543210fedcba987654321' });
      expect(result.bookResolutions?.['10']).toContainEqual(expect.objectContaining({ stepId: 'handover', argPath: 'target', entry: 'treasury' }));
      expect(result.bookHashes).toEqual({ local: hash });
    });

    it('fails loudly when the target entry is missing', async () => {
      const missing = handover();
      (missing.steps[1] as { target: unknown }).target = { kind: 'book', name: 'nobody' };
      await expect(resolveBookPointers(missing, frozen, 'profile', undefined, { books })).rejects.toMatchObject({ code: 'BOOK_ENTRY_UNRESOLVED' });
    });
  });
});
