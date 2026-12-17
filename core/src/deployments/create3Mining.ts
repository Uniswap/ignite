import { getAddress, type Hex } from 'viem';
import {
  CREATE3_SALT_MINER_PLUGIN_ID,
  CREATEX_ADDRESS,
  type Create3SaltProtection,
  type Hex32,
  type MineCreate3SaltRequest,
  type MineCreate3SaltResult,
} from '@ignite/api';
import type { PluginResponse } from '@ignite/plugin-types/types';
import { IgniteError } from '../types/errors.js';
import { createXSaltMode, predictCreate3Address } from './create3.js';

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
// Benchmarks are short so the estimate is fresh without holding the user up.
const BENCHMARK_SECONDS = 3;

export type ExecutePlugin = (
  pluginId: string,
  operation: string,
  options: Record<string, unknown>,
  opts: {
    chainScope: number | 'none';
    onOutput?: (text: string) => void;
    signal?: AbortSignal;
  }
) => Promise<PluginResponse<unknown>>;

function normalizedPrefix(prefix: string): string {
  return prefix.replace(/^0x/i, '').toLowerCase();
}

function protectionOf(
  salt: Hex32,
  caller: Hex | undefined
): Create3SaltProtection | undefined {
  const mode = createXSaltMode(salt, caller);
  if (mode.redeployProtection === 'unspecified' || mode.sender === 'random')
    return undefined;
  const chain = mode.redeployProtection ? '-chain' : '';
  return `${mode.sender === 'msg-sender' ? 'sender' : 'open'}${chain}` as Create3SaltProtection;
}

/**
 * Checks a mined salt independently of the miner: its layout must match the
 * requested protection, and core's own CREATE3 derivation must produce the
 * reported address with the requested prefix.
 */
export function checkMinedSalt(
  request: MineCreate3SaltRequest,
  salt: string,
  predictedAddress: string
): MineCreate3SaltResult {
  if (!HEX32.test(salt) || !ADDRESS.test(predictedAddress))
    throw new IgniteError(
      'The miner returned a malformed salt or address',
      'CREATE3_MINE_INVALID'
    );
  const caller = request.caller as Hex | undefined;
  if (protectionOf(salt as Hex32, caller) !== request.protection)
    throw new IgniteError(
      `The mined salt does not have the requested ${request.protection} layout`,
      'CREATE3_MINE_INVALID'
    );
  const sender =
    request.protection === 'sender' || request.protection === 'sender-chain'
      ? caller!
      : (ZERO_ADDRESS as Hex);
  const derived = predictCreate3Address(salt as Hex32, sender, request.chainId);
  if (derived.toLowerCase() !== predictedAddress.toLowerCase())
    throw new IgniteError(
      `The miner reported ${predictedAddress} but the salt deploys to ${derived}`,
      'CREATE3_MINE_MISMATCH'
    );
  if (
    !derived.slice(2).toLowerCase().startsWith(normalizedPrefix(request.prefix))
  )
    throw new IgniteError(
      `The mined address ${derived} does not start with 0x${normalizedPrefix(request.prefix)}`,
      'CREATE3_MINE_MISMATCH'
    );
  return { salt: salt.toLowerCase(), predictedAddress: getAddress(derived) };
}

function unwrap(response: PluginResponse<unknown>): Record<string, unknown> {
  if (!response.success)
    throw new IgniteError(
      `Salt mining failed: ${response.error.message}`,
      'CREATE3_MINE_FAILED',
      { pluginCode: response.error.code }
    );
  if (!response.data || typeof response.data !== 'object')
    throw new IgniteError(
      'The miner returned an invalid result',
      'CREATE3_MINE_INVALID'
    );
  return response.data as Record<string, unknown>;
}

function minerOptions(
  chainId: number,
  params: Record<string, unknown>
): Record<string, unknown> {
  // The plugin refuses to run unless it is addressed as a CreateX miner, so it
  // cannot be mistaken for a CREATE2 deployment type.
  return { chainId, initcode: '0x', proxyAddress: CREATEX_ADDRESS, params };
}

export async function mineCreate3Salt(
  execute: ExecutePlugin,
  request: MineCreate3SaltRequest,
  ctx: { log: (line: string) => void; signal: AbortSignal }
): Promise<MineCreate3SaltResult> {
  const params = {
    prefix: normalizedPrefix(request.prefix),
    protection: request.protection,
    ...(request.caller ? { caller: request.caller } : {}),
  };
  const data = unwrap(
    await execute(
      CREATE3_SALT_MINER_PLUGIN_ID,
      'prepareDeployment',
      minerOptions(request.chainId, params),
      { chainScope: 'none', onOutput: ctx.log, signal: ctx.signal }
    )
  );
  return checkMinedSalt(
    request,
    String(data.salt),
    String(data.predictedAddress)
  );
}

export async function benchmarkCreate3Salt(
  execute: ExecutePlugin
): Promise<number> {
  const data = unwrap(
    await execute(
      CREATE3_SALT_MINER_PLUGIN_ID,
      'prepareDeployment',
      minerOptions(1, { benchmarkSeconds: BENCHMARK_SECONDS }),
      { chainScope: 'none' }
    )
  );
  const note = Array.isArray(data.notes)
    ? data.notes.find(
        (entry): entry is string =>
          typeof entry === 'string' && entry.startsWith('salts_per_second=')
      )
    : undefined;
  const rate = note ? Number(note.slice('salts_per_second='.length)) : NaN;
  if (!Number.isFinite(rate) || rate <= 0)
    throw new IgniteError(
      'The miner benchmark returned no rate',
      'CREATE3_MINE_INVALID'
    );
  return rate;
}
