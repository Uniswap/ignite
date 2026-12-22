import { keccak256, size, type Hex } from 'viem';
import type { Create2CallData } from '@ignite/api';

export interface Create2CallFacts {
  mode: 'create2' | 'create';
  salt?: Hex;
  initcodeHash: Hex;
  initcodeBytes: number;
}

// What identifies a create2 call before launch: how it creates, with what
// salt, and which fixed initcode (its args are shown alongside).
export function create2CallFacts(create2: Create2CallData): Create2CallFacts {
  const mode = create2.mode ?? 'create2';
  return {
    mode,
    ...(mode === 'create2' && create2.salt ? { salt: create2.salt } : {}),
    initcodeHash: keccak256(create2.initcode),
    initcodeBytes: size(create2.initcode),
  };
}

// One line per input value: literals as typed, pointers by what they name.
export function create2ArgDisplay(
  value: unknown,
  stepLabel: (stepId: string) => string
): string {
  if (value === undefined) return 'missing';
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const ref = (value as { $ref?: { stepId?: unknown } }).$ref;
    if (ref && typeof ref.stepId === 'string') return `address of ${stepLabel(ref.stepId)}`;
    const book = (value as { $book?: { name?: unknown } }).$book;
    if (book && typeof book.name === 'string') return `book: ${book.name}`;
  }
  return JSON.stringify(value);
}
