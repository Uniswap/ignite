// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import type { RunRecord } from '@ignite/api';
import {
  addressBookCandidatesFromRun,
  candidateConflicts,
  mergeRunCandidate,
  slugAddressBookName,
} from '../runAddressBook';
import { runSaveRenameValid } from '../SaveRunAddressesDialog';

describe('run address book generation', () => {
  it('slugifies names, auto-suffixes duplicates, and collapses only identical addresses', () => {
    const one = '0x1111111111111111111111111111111111111111' as const;
    const two = '0x2222222222222222222222222222222222222222' as const;
    const run = {
      plan: {
        chains: [1, 10],
        contracts: [
          { id: 'a', contractName: 'My Token' },
          { id: 'b', contractName: 'My Token' },
        ],
        steps: [
          { id: 'deploy-a', kind: 'deploy', contractId: 'a' },
          { id: 'deploy-b', kind: 'deploy', contractId: 'b' },
        ],
      },
      lanes: {
        '1': {
          steps: [
            {
              stepId: 'deploy-a',
              status: 'confirmed',
              address: one,
              attempts: [],
            },
            {
              stepId: 'deploy-b',
              status: 'confirmed',
              address: one,
              attempts: [],
            },
          ],
        },
        '10': {
          steps: [
            {
              stepId: 'deploy-a',
              status: 'skipped',
              address: one,
              attempts: [{ resolution: 'accept-deployed' }],
            },
            {
              stepId: 'deploy-b',
              status: 'confirmed',
              address: two,
              attempts: [],
            },
          ],
        },
      },
    } as unknown as RunRecord;

    expect(addressBookCandidatesFromRun(run)).toMatchObject([
      { name: 'my-token', entry: { name: 'my-token', address: one } },
      {
        name: 'my-token-2',
        entry: { name: 'my-token-2', perChain: { '1': one, '10': two } },
      },
    ]);
    expect(slugAddressBookName('  Wrapped / Proxy!!! ')).toBe('wrapped-proxy');
  });

  it('shows per-chain collisions and applies keep or replace while adding missing chains', () => {
    const current = '0x1111111111111111111111111111111111111111' as const;
    const incoming = '0x2222222222222222222222222222222222222222' as const;
    const candidate = {
      stepId: 'deploy',
      name: 'token',
      entry: { name: 'token', perChain: { '1': incoming, '10': incoming } },
      resolutions: { '1': incoming, '10': incoming },
    };
    const existing = { name: 'token', perChain: { '1': current } };
    expect(candidateConflicts(existing, candidate)).toEqual([
      { chainId: '1', current, incoming },
    ]);
    expect(mergeRunCandidate(existing, candidate, new Set())).toEqual({
      name: 'token',
      perChain: { '1': current, '10': incoming },
    });
    expect(mergeRunCandidate(existing, candidate, new Set(['1']))).toEqual({
      name: 'token',
      perChain: { '1': incoming, '10': incoming },
    });
  });

  it('rejects run-save renames that collide with existing or pending names', () => {
    const candidates = [
      { stepId: 'one', name: 'token', entry: { name: 'token', address: '0x1111111111111111111111111111111111111111' as const }, resolutions: {} },
      { stepId: 'two', name: 'vault', entry: { name: 'vault', address: '0x2222222222222222222222222222222222222222' as const }, resolutions: {} },
      { stepId: 'three', name: 'new-contract', entry: { name: 'new-contract', address: '0x3333333333333333333333333333333333333333' as const }, resolutions: {} },
    ];
    const current = [{ name: 'token', address: '0x4444444444444444444444444444444444444444' as const }, { name: 'vault', address: '0x5555555555555555555555555555555555555555' as const }];
    const choices = { one: { action: 'rename' as const, name: 'release-owner' }, two: { action: 'rename' as const, name: 'release-owner' } };
    expect(runSaveRenameValid('one', 'token', current, candidates, choices)).toBe(false);
    expect(runSaveRenameValid('one', 'new-contract', current, candidates, choices)).toBe(false);
    expect(runSaveRenameValid('one', 'release-owner', current, candidates, choices)).toBe(false);
    expect(runSaveRenameValid('one', 'release-owner-2', current, candidates, choices)).toBe(true);
  });

  // Review item: a single-chain or partial run used to collapse to a global
  // entry, which then resolved to that address on chains never deployed to.
  it('keeps partial-run addresses per chain instead of collapsing to global', () => {
    const one = '0x1111111111111111111111111111111111111111' as const;
    const run = {
      plan: {
        chains: [1, 10],
        contracts: [{ id: 'a', contractName: 'Vault' }],
        steps: [{ id: 'deploy-a', kind: 'deploy', contractId: 'a' }],
      },
      lanes: {
        '1': { steps: [{ stepId: 'deploy-a', status: 'confirmed', address: one, attempts: [] }] },
        '10': { steps: [{ stepId: 'deploy-a', status: 'failed', attempts: [] }] },
      },
    } as unknown as RunRecord;
    expect(addressBookCandidatesFromRun(run)[0]?.entry).toEqual({ name: 'vault', perChain: { '1': one } });
  });

  it('offers the address a create2 call step created, named by its step id', () => {
    const one = '0x1111111111111111111111111111111111111111' as const;
    const run = {
      plan: {
        chains: [1],
        contracts: [],
        steps: [
          { id: 'v2-factory', kind: 'call', target: { kind: 'address', address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' }, create2: { mode: 'create', initcode: '0x6000' } },
          { id: 'set-owner', kind: 'call', target: { kind: 'step', stepId: 'v2-factory' }, signature: 'setOwner(address)' },
        ],
      },
      lanes: { '1': { steps: [
        { stepId: 'v2-factory', status: 'confirmed', address: one, attempts: [] },
        { stepId: 'set-owner', status: 'confirmed', attempts: [] },
      ] } },
    } as unknown as RunRecord;
    expect(addressBookCandidatesFromRun(run)).toMatchObject([{ stepId: 'v2-factory', name: 'v2-factory', entry: { name: 'v2-factory', perChain: { '1': one } } }]);
  });

  it('still collapses to global when every plan chain confirmed the same address', () => {
    const one = '0x1111111111111111111111111111111111111111' as const;
    const confirmed = { steps: [{ stepId: 'deploy-a', status: 'confirmed', address: one, attempts: [] }] };
    const run = {
      plan: { chains: [1, 10], contracts: [{ id: 'a', contractName: 'Vault' }], steps: [{ id: 'deploy-a', kind: 'deploy', contractId: 'a' }] },
      lanes: { '1': confirmed, '10': confirmed },
    } as unknown as RunRecord;
    expect(addressBookCandidatesFromRun(run)[0]?.entry).toEqual({ name: 'vault', address: one });
  });
  it('keeps a single-chain run per chain even though every plan chain confirmed', () => {
    const one = '0x1111111111111111111111111111111111111111' as const;
    const run = {
      plan: { chains: [1], contracts: [{ id: 'a', contractName: 'Vault' }], steps: [{ id: 'deploy-a', kind: 'deploy', contractId: 'a' }] },
      lanes: { '1': { steps: [{ stepId: 'deploy-a', status: 'confirmed', address: one, attempts: [] }] } },
    } as unknown as RunRecord;
    expect(addressBookCandidatesFromRun(run)[0]?.entry).toEqual({ name: 'vault', perChain: { '1': one } });
  });
});
