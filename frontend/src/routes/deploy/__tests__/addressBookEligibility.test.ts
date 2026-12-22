// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import type { AddressBookView } from '@ignite/api';
import {
  addressBookPickerChoices,
  filterAddressBookChoices,
  workflowBookSourceKey,
} from '../addressBookEligibility';

const localOne = '0x1111111111111111111111111111111111111111' as const;
const localTen = '0x1010101010101010101010101010101010101010' as const;
const repoAddress = '0x2222222222222222222222222222222222222222' as const;
const books: AddressBookView[] = [
  {
    source: { kind: 'local' },
    writable: true,
    bookHash: 'a'.repeat(64),
    entries: [
      { name: 'treasury', perChain: { '1': localOne, '10': localTen } },
    ],
  },
  {
    source: { kind: 'repo', repoPathOrUrl: '/repos/protocol' },
    writable: true,
    bookHash: 'b'.repeat(64),
    entries: [{ name: 'treasury', address: repoAddress }],
  },
];

describe('address book picker eligibility', () => {
  it('disambiguates duplicate names, bakes only stable globals, and links only the contextual book', () => {
    const choices = addressBookPickerChoices(books, {
      selectedChainIds: [1, 10],
      contextualSourceKey: 'local',
      allowLink: true,
    });
    expect(
      choices.map((choice) => ({
        source: choice.sourceLabel,
        plainAddress: choice.plainAddress,
        canLink: choice.canLink,
      }))
    ).toEqual([
      { source: 'local', plainAddress: undefined, canLink: true },
      { source: 'repo protocol', plainAddress: repoAddress, canLink: false },
    ]);
  });

  it('allows differing global link resolutions and ignores a masked unresolved chain', () => {
    const maskedBooks: AddressBookView[] = [
      {
        source: { kind: 'local' },
        writable: true,
        bookHash: 'a'.repeat(64),
        entries: [{ name: 'owner', perChain: { '1': localOne } }],
      },
    ];
    const choice = addressBookPickerChoices(maskedBooks, {
      selectedChainIds: [1, 10],
      maskedChainIds: [10],
      contextualSourceKey: 'local',
      allowLink: true,
    })[0]!;
    expect(choice.canLink).toBe(true);
    expect(choice.plainAddress).toBeUndefined();
  });

  it('uses the one effective chain for a per-chain override field', () => {
    const choices = addressBookPickerChoices(books, {
      selectedChainIds: [1, 10],
      chainId: 10,
      contextualSourceKey: 'repo:/repos/protocol',
      allowLink: true,
    });
    expect(choices).toEqual([
      expect.objectContaining({
        sourceLabel: 'local',
        plainAddress: localTen,
        canLink: false,
      }),
      expect.objectContaining({
        sourceLabel: 'repo protocol',
        plainAddress: repoAddress,
        canLink: true,
      }),
    ]);
  });

  it('allows a contextual link when every selected chain is masked', () => {
    const choice = addressBookPickerChoices([{ source: { kind: 'local' }, writable: true, bookHash: 'a'.repeat(64), entries: [{ name: 'future-owner', perChain: { '137': localOne } }] }], { selectedChainIds: [1, 10], maskedChainIds: [1, 10], contextualSourceKey: 'local', allowLink: true })[0];
    expect(choice?.canLink).toBe(true);
    expect(choice?.plainAddress).toBeUndefined();
  });
});

describe('address book picker search', () => {
  const choice = (name: string, sourceLabel: string) =>
    ({ entry: { name }, sourceLabel }) as Parameters<typeof filterAddressBookChoices>[0][number];

  // Review item: the query was lowercased but the haystack was not, so any
  // uppercase source label never matched.
  it('matches case-insensitively on both sides', () => {
    const choices = [choice('treasury', 'Uniswap/contracts'), choice('owner', 'Local address book')];
    expect(filterAddressBookChoices(choices, 'CONTRACTS').map((item) => item.entry.name)).toEqual(['treasury']);
    expect(filterAddressBookChoices(choices, 'local').map((item) => item.entry.name)).toEqual(['owner']);
  });

  it('returns every choice for an empty query and none for a miss', () => {
    const choices = [choice('treasury', 'Local address book')];
    expect(filterAddressBookChoices(choices, '  ')).toHaveLength(1);
    expect(filterAddressBookChoices(choices, 'nope')).toHaveLength(0);
  });
  // A local workflow got a "repo:" key, which never matches the local book, so
  // Link was not offered and per-chain-only local entries were hidden.
  it('keys a local workflow to the local book and a repo workflow to its repo', () => {
    expect(workflowBookSourceKey({ repoPathOrUrl: '/r', local: true })).toBe('local');
    expect(workflowBookSourceKey({ repoPathOrUrl: '/r', local: false })).toBe('repo:/r');
    expect(workflowBookSourceKey({ repoPathOrUrl: '/r' })).toBe('repo:/r');
    expect(workflowBookSourceKey(undefined)).toBe('local');
  });
});
