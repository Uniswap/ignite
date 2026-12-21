import {
  concatHex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  numberToHex,
  pad,
  sliceHex,
  type Hex,
} from 'viem';
import { CREATEX_ADDRESS, type Hex32 } from '@ignite/api';
import { IgniteError } from '../types/errors.js';

// keccak256 of CreateX's CREATE3 proxy child bytecode
// (0x67363d3d37363d34f03d5260086018f3), as hardcoded in computeCreate3Address.
export const CREATEX_PROXY_INITCODE_HASH =
  '0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f' as const;

export const DEPLOY_CREATE3_ABI = [
  {
    type: 'function',
    name: 'deployCreate3',
    stateMutability: 'payable',
    inputs: [
      { name: 'salt', type: 'bytes32' },
      { name: 'initCode', type: 'bytes' },
    ],
    outputs: [{ name: 'newContract', type: 'address' }],
  },
] as const;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** How CreateX's `_parseSalt` reads a salt for a given caller. */
export interface CreateXSaltMode {
  sender: 'msg-sender' | 'zero' | 'random';
  redeployProtection: boolean | 'unspecified';
}

export function createXSaltMode(
  salt: Hex32,
  sender: Hex | undefined
): CreateXSaltMode {
  const head = sliceHex(salt, 0, 20).toLowerCase();
  const flag = sliceHex(salt, 20, 21).toLowerCase();
  const redeployProtection =
    flag === '0x01' ? true : flag === '0x00' ? false : 'unspecified';
  // msg.sender is never the zero address, so a zero head is always the
  // open mode even when no caller is known yet.
  if (sender && head !== ZERO_ADDRESS && head === sender.toLowerCase())
    return { sender: 'msg-sender', redeployProtection };
  if (head === ZERO_ADDRESS) return { sender: 'zero', redeployProtection };
  return { sender: 'random', redeployProtection };
}

/** Mirrors CreateX `_guard`; throws where CreateX reverts with InvalidSalt. */
export function guardCreateXSalt(
  salt: Hex32,
  sender: Hex,
  chainId: number
): Hex32 {
  const mode = createXSaltMode(salt, sender);
  const chain = pad(numberToHex(chainId), { size: 32 });
  if (mode.sender === 'msg-sender' && mode.redeployProtection === true)
    return keccak256(
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
        [sender, BigInt(chainId), salt]
      )
    ) as Hex32;
  if (mode.sender === 'msg-sender' && mode.redeployProtection === false)
    return keccak256(concatHex([pad(sender, { size: 32 }), salt])) as Hex32;
  if (mode.sender === 'zero' && mode.redeployProtection === true)
    return keccak256(concatHex([chain, salt])) as Hex32;
  if (mode.redeployProtection === 'unspecified' && mode.sender !== 'random')
    throw new IgniteError(
      `CreateX rejects salt ${salt}: byte 21 must be 0x00 or 0x01 when the first 20 bytes are the caller or zero`,
      'CREATE3_SALT_INVALID'
    );
  // CreateX leaves a salt unhashed only when it equals its own pseudo-random
  // `_generateSalt()`, which only the parameterless overload produces.
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }], [salt])) as Hex32;
}

/** CreateX computeCreate3Address(guardedSalt): CREATE2 proxy, then its nonce-1 CREATE. */
export function create3AddressFromGuardedSalt(
  guardedSalt: Hex32,
  factory: Hex = CREATEX_ADDRESS
): Hex {
  const proxy =
    `0x${keccak256(concatHex(['0xff', factory, guardedSalt, CREATEX_PROXY_INITCODE_HASH])).slice(-40)}` as Hex;
  return getAddress(
    `0x${keccak256(concatHex(['0xd694', proxy, '0x01'])).slice(-40)}`
  );
}

export function predictCreate3Address(
  salt: Hex32,
  sender: Hex,
  chainId: number
): Hex {
  return create3AddressFromGuardedSalt(guardCreateXSalt(salt, sender, chainId));
}

/**
 * Plan-level prediction. A salt whose first 20 bytes are neither zero nor
 * the signer is read by CreateX as an unprotected salt, which is almost
 * always a mistyped or wrong signer, so it is refused here.
 */
export function predictPlanCreate3Address(
  stepId: string,
  salt: Hex32,
  sender: Hex | undefined,
  chainId: number
): Hex {
  const mode = createXSaltMode(salt, sender);
  if (mode.sender === 'random') {
    if (!sender)
      throw new IgniteError(
        `Create3 step ${stepId} needs a signer to check its sender-protected salt`,
        'CREATE3_SIGNER_REQUIRED',
        { stepId, chainId }
      );
    throw new IgniteError(
      `Create3 salt for ${stepId} is bound to ${getAddress(sliceHex(salt, 0, 20))} but the signer on chain ${chainId} is ${getAddress(sender)}`,
      'CREATE3_SALT_SENDER_MISMATCH',
      { stepId, chainId }
    );
  }
  return predictCreate3Address(salt, sender ?? ZERO_ADDRESS, chainId);
}

export function create3Calldata(salt: Hex32, initcode: Hex): Hex {
  return encodeFunctionData({
    abi: DEPLOY_CREATE3_ABI,
    functionName: 'deployCreate3',
    args: [salt, initcode],
  });
}

export function decodeCreate3Calldata(
  data: Hex
): { salt: Hex32; initcode: Hex } | undefined {
  try {
    const decoded = decodeFunctionData({ abi: DEPLOY_CREATE3_ABI, data });
    return { salt: decoded.args[0] as Hex32, initcode: decoded.args[1] };
  } catch {
    return undefined;
  }
}
