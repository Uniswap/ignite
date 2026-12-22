import type { AddressBookEntry, Hex } from '@ignite/api';

// One editable row of the address book page. `rowId` is stable for the life
// of the row so React keeps the same inputs mounted while the name changes,
// and `perChainText` keeps the raw override text so a half-typed pair such as
// "1" or "1=0x12" survives re-renders instead of being reparsed away.
export interface AddressBookRow {
  rowId: string;
  entry: AddressBookEntry;
  perChainText: string;
}

let nextRowId = 0;
const newRowId = () => `row-${++nextRowId}`;

export function formatPerChain(perChain: AddressBookEntry['perChain']): string {
  return Object.entries(perChain ?? {})
    .map(([chain, address]) => `${chain}=${address}`)
    .join(', ');
}

// Parses "chain=address" pairs separated by commas. Parts without "=" or with
// an empty side are incomplete and are skipped rather than throwing; the raw
// text stays in the row so the user can keep typing.
export function parsePerChain(text: string): Record<string, Hex> | undefined {
  const pairs: Array<[string, Hex]> = [];
  for (const part of text.split(',')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const chain = part.slice(0, separator).trim();
    const address = part.slice(separator + 1).trim();
    if (!chain || !address) continue;
    pairs.push([chain, address as Hex]);
  }
  return pairs.length ? Object.fromEntries(pairs) : undefined;
}

export function rowsFromEntries(entries: AddressBookEntry[]): AddressBookRow[] {
  return entries.map((entry) => ({
    rowId: newRowId(),
    entry,
    perChainText: formatPerChain(entry.perChain),
  }));
}

export function blankRow(): AddressBookRow {
  return {
    rowId: newRowId(),
    entry: { name: '' } as AddressBookEntry,
    perChainText: '',
  };
}

export function updateRow(
  row: AddressBookRow,
  patch: Partial<AddressBookEntry> & { perChainText?: string }
): AddressBookRow {
  const { perChainText, ...entryPatch } = patch;
  if (perChainText === undefined)
    return { ...row, entry: { ...row.entry, ...entryPatch } };
  const perChain = parsePerChain(perChainText);
  const entry = { ...row.entry, ...entryPatch };
  if (perChain) entry.perChain = perChain;
  else delete entry.perChain;
  return { ...row, entry, perChainText };
}

export function entriesFromRows(rows: AddressBookRow[]): AddressBookEntry[] {
  return rows.map((row) => row.entry);
}
