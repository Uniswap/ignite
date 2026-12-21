// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import {
  blankRow,
  entriesFromRows,
  parsePerChain,
  rowsFromEntries,
  updateRow,
} from '../addressBookRows';

const a = '0x1111111111111111111111111111111111111111';
const b = '0x2222222222222222222222222222222222222222';

describe('address book page rows', () => {
  // Review item: "1" (before the "=") used to throw on address!.trim().
  it('does not throw on a part typed without "="', () => {
    expect(() => parsePerChain('1')).not.toThrow();
    expect(parsePerChain('1')).toBeUndefined();
    expect(parsePerChain('1=')).toBeUndefined();
    expect(parsePerChain('=0xabc')).toBeUndefined();
  });

  it('parses only complete pairs and keeps the raw text while typing', () => {
    const row = updateRow(blankRow(), { perChainText: `1=${a}, 10` });
    expect(row.perChainText).toBe(`1=${a}, 10`);
    expect(row.entry.perChain).toEqual({ '1': a });
    const done = updateRow(row, { perChainText: `1=${a}, 10=${b}` });
    expect(done.entry.perChain).toEqual({ '1': a, '10': b });
    const cleared = updateRow(done, { perChainText: '' });
    expect(cleared.entry.perChain).toBeUndefined();
  });

  // Review item: rows were keyed by name, so each keystroke in the name
  // remounted the row and dropped focus.
  it('keeps the row id stable while the name changes', () => {
    const [row] = rowsFromEntries([{ name: 'treasury', address: a }]);
    const renamed = updateRow(updateRow(row!, { name: 't' }), { name: 'tr' });
    expect(renamed.rowId).toBe(row!.rowId);
    expect(entriesFromRows([renamed])).toEqual([{ name: 'tr', address: a }]);
  });

  it('gives every row a distinct id', () => {
    const rows = [...rowsFromEntries([{ name: 'x', address: a }, { name: 'x', address: b }]), blankRow()];
    expect(new Set(rows.map((row) => row.rowId)).size).toBe(3);
  });
});
