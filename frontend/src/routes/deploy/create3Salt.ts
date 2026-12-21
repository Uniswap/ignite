import type { Create3SaltProtection } from '@ignite/api';

const ZERO_ADDRESS = '0000000000000000000000000000000000000000';

/** Expected seconds to find an address with `length` fixed hex characters. */
export function estimateMiningSeconds(
  length: number,
  saltsPerSecond: number
): number {
  return 16 ** length / saltsPerSecond;
}

const UNITS: Array<[number, string]> = [
  [86_400 * 365, 'year'],
  [86_400, 'day'],
  [3600, 'hour'],
  [60, 'minute'],
  [1, 'second'],
];

export function formatDuration(seconds: number): string {
  if (seconds < 1) return 'under a second';
  const [size, unit] = UNITS.find(([size]) => seconds >= size)!;
  const count = Math.round(seconds / size);
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** The saltmill command that mines the same salt natively. */
export function saltmillCommand(input: {
  prefix: string;
  protection: Create3SaltProtection;
  caller?: string;
  chainId?: number;
}): string {
  const parts = ['saltmill', '--scheme', 'create3'];
  if (input.protection === 'sender' || input.protection === 'sender-chain')
    parts.push('--caller', input.caller || '<signer address>');
  else parts.push('--guard', 'createx-open');
  if (input.protection === 'sender-chain' || input.protection === 'open-chain')
    parts.push('--chain-id', String(input.chainId ?? '<chain id>'));
  parts.push('--prefix', input.prefix.replace(/^0x/i, ''));
  return parts.join(' ');
}

/**
 * Explains a salt CreateX would reject, or one bound to an address other
 * than the signer. Returns undefined for a usable salt.
 */
export function create3SaltIssue(
  salt: string,
  signer: string | undefined
): string | undefined {
  if (!/^0x[0-9a-fA-F]{64}$/.test(salt)) return 'Use a 32-byte hex salt.';
  const head = salt.slice(2, 42).toLowerCase();
  const flag = salt.slice(42, 44).toLowerCase();
  const isSigner = Boolean(signer) && head === signer!.slice(2).toLowerCase();
  if ((isSigner || head === ZERO_ADDRESS) && flag !== '00' && flag !== '01')
    return 'CreateX rejects this salt: byte 21 must be 00 (same address on every chain) or 01 (bound to one chain).';
  if (!isSigner && head !== ZERO_ADDRESS)
    return signer
      ? `This salt starts with 0x${head}, not the signer ${signer}. Only that address could deploy with it.`
      : 'Pick a signer to check this salt: its first 20 bytes must be the signer or zero.';
  return undefined;
}

/**
 * Warns about what the salt bytes themselves allow, whatever protection the
 * form says: a zero head lets anyone deploy to the address, and flag 00 makes
 * that address the same on every chain.
 */
export function create3SaltWarning(salt: string): string | undefined {
  if (!/^0x[0-9a-fA-F]{64}$/.test(salt)) return undefined;
  if (salt.slice(2, 42) !== ZERO_ADDRESS) return undefined;
  return salt.slice(42, 44) === '00'
    ? 'This salt is not tied to a signer: anyone who sees it can deploy different code to this address first, on any chain.'
    : 'This salt is not tied to a signer: anyone who sees it can deploy different code to this address on this chain first.';
}
