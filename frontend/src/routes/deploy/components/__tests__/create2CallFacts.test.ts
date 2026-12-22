// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import { create2ArgDisplay, create2CallFacts } from '../create2CallFacts';

describe('create2 call facts', () => {
  const salt = `0x${'11'.repeat(32)}` as const;

  it('reports mode, salt, initcode hash and size for a create2-mode call', () => {
    expect(create2CallFacts({ salt, initcode: '0x600060' })).toEqual({ mode: 'create2', salt, initcodeHash: keccak256('0x600060'), initcodeBytes: 3 });
  });

  it('reports no salt for a create-mode call', () => {
    expect(create2CallFacts({ mode: 'create', initcode: '0x6000' })).toEqual({ mode: 'create', initcodeHash: keccak256('0x6000'), initcodeBytes: 2 });
  });

  it('shows literals, step pointers, book pointers and missing values', () => {
    const label = (id: string) => `label ${id}`;
    expect(create2ArgDisplay('0x1111111111111111111111111111111111111111', label)).toBe('0x1111111111111111111111111111111111111111');
    expect(create2ArgDisplay({ $ref: { kind: 'step', stepId: 'v2' } }, label)).toBe('address of label v2');
    expect(create2ArgDisplay({ $book: { name: 'fee-setter' } }, label)).toBe('book: fee-setter');
    expect(create2ArgDisplay(undefined, label)).toBe('missing');
    expect(create2ArgDisplay(['1', '2'], label)).toBe('["1","2"]');
  });
});
