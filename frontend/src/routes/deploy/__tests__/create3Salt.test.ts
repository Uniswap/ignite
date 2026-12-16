// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import type { ChainInfo } from '@ignite/api';
import type { DeployDraftState } from '../../../store/features/deployments/types';
import { workflowDocumentFromDraft } from '../../../store/features/deployments/workflowDraft';
import {
  create3SaltIssue,
  create3SaltWarning,
  estimateMiningSeconds,
  formatDuration,
  saltmillCommand,
} from '../create3Salt';
import { planFromDraft } from '../planFromDraft';

const SIGNER = '0x2179a60856E37dfeAacA0ab043B931fE224b27B6';
const UR_SALT =
  '0x2179a60856e37dfeaaca0ab043b931fe224b27b6008dcec3df9aa80101000000' as const;

describe('create3 salt helpers', () => {
  it('estimates 16^n tries at the measured rate', () => {
    const rate = 66_000_000;
    expect(formatDuration(estimateMiningSeconds(4, rate))).toBe(
      'under a second'
    );
    expect(formatDuration(estimateMiningSeconds(6, rate))).toBe(
      'under a second'
    );
    expect(formatDuration(estimateMiningSeconds(8, rate))).toBe('1 minute');
    expect(formatDuration(estimateMiningSeconds(10, rate))).toBe('5 hours');
  });

  it('renders the native saltmill command for each protection mode', () => {
    expect(
      saltmillCommand({
        prefix: '00000000',
        protection: 'sender',
        caller: SIGNER,
      })
    ).toBe(`saltmill --scheme create3 --caller ${SIGNER} --prefix 00000000`);
    expect(
      saltmillCommand({
        prefix: '0x00',
        protection: 'sender-chain',
        caller: SIGNER,
        chainId: 10,
      })
    ).toBe(
      `saltmill --scheme create3 --caller ${SIGNER} --chain-id 10 --prefix 00`
    );
    expect(saltmillCommand({ prefix: 'c0ffee', protection: 'open' })).toBe(
      'saltmill --scheme create3 --guard createx-open --prefix c0ffee'
    );
  });

  it('flags salts CreateX rejects or that are bound to another address', () => {
    expect(create3SaltIssue(UR_SALT, SIGNER)).toBeUndefined();
    expect(
      create3SaltIssue(`0x${'00'.repeat(20)}01${'00'.repeat(11)}`, SIGNER)
    ).toBeUndefined();
    expect(
      create3SaltIssue(`${SIGNER.toLowerCase()}02${'00'.repeat(11)}`, SIGNER)
    ).toMatch(/byte 21/);
    expect(
      create3SaltIssue(UR_SALT, '0x0000000000000000000000000000000000000001')
    ).toMatch(/not the signer/);
    expect(create3SaltIssue('0x12', SIGNER)).toMatch(/32-byte/);
  });
});

describe('create3 salt warning', () => {
  it('warns about an unprotected salt from its bytes alone', () => {
    expect(
      create3SaltWarning(`0x${'00'.repeat(20)}00${'00'.repeat(10)}01`)
    ).toMatch(/on any chain/);
    expect(
      create3SaltWarning(`0x${'00'.repeat(20)}01${'00'.repeat(10)}01`)
    ).toMatch(/on this chain/);
    expect(create3SaltWarning(UR_SALT)).toBeUndefined();
  });
});

describe('create3 draft conversion', () => {
  const chains = [
    {
      chainId: 1,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    },
  ] as ChainInfo[];
  const draft: DeployDraftState = {
    contracts: [
      {
        id: 'router',
        repoPathOrUrl: '/repo',
        frameworkId: 'foundry',
        artifactPath: 'R.json',
        contractName: 'Router',
        sourcePath: 'R.sol',
      },
    ],
    chains: [1],
    rpcSelection: {},
    explorerSelection: {},
    signers: {
      global: { pluginId: 'wallet', accountId: 'main', address: SIGNER },
    },
    unseenIds: [],
    steps: [{ id: 'deploy-router', kind: 'deploy', contractId: 'router' }],
    deployExtras: {
      'deploy-router': {
        strategy: {
          kind: 'create3',
          salt: UR_SALT,
          saltSource: 'mine',
          prefix: '00000000',
          protection: 'sender',
        },
      },
    },
  };

  it('puts only the salt into the plan step', () => {
    expect(planFromDraft(draft, chains).steps[0]).toEqual({
      id: 'deploy-router',
      kind: 'deploy',
      contractId: 'router',
      strategy: { kind: 'create3', salt: UR_SALT },
    });
  });

  it('refuses a create3 step without a salt', () => {
    expect(() =>
      planFromDraft(
        {
          ...draft,
          deployExtras: { 'deploy-router': { strategy: { kind: 'create3' } } },
        },
        chains
      )
    ).toThrow('needs a salt');
  });

  it('writes a schema-valid create3 strategy into a bound workflow', () => {
    const workflowDocument = {
      schemaVersion: 1,
      sources: [],
      steps: [{ id: 'deploy-router', kind: 'deploy', contractId: 'router' }],
      requiredPlugins: [],
      outputs: [],
    };
    const document = workflowDocumentFromDraft({
      ...draft,
      workflowDocument,
    } as unknown as DeployDraftState);
    expect(document.steps[0]).toMatchObject({
      strategy: { kind: 'create3', salt: UR_SALT },
    });
    expect(
      (document.steps[0] as { strategy: Record<string, unknown> }).strategy
    ).not.toHaveProperty('prefix');
  });
});
