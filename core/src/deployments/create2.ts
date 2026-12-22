import { concatHex, keccak256, sliceHex } from 'viem';
import { CREATE2_PROXY_ADDRESS, type DeployStrategy, type Hex, type Hex32 } from '@ignite/api';
import { decodeCreate3Calldata } from './create3.js';

export function predictCreate2Address(salt: Hex32, initcodeHash: Hex32, proxy: Hex = CREATE2_PROXY_ADDRESS): Hex {
  return `0x${keccak256(concatHex(['0xff', proxy, salt, initcodeHash])).slice(-40)}` as Hex;
}

export function initcodeHashOf(initcode: Hex): Hex32 { return keccak256(initcode) as Hex32; }
export function create2Calldata(salt: Hex32, initcode: Hex): Hex { return concatHex([salt, initcode]); }

export function decomposeCreationCalldata(data: Hex, linkedCreationCode: Hex, strategy: 'create' | 'create2' | 'create3'): { constructorData: Hex } | undefined {
  if (strategy === 'create') {
    if (!data.toLowerCase().startsWith(linkedCreationCode.toLowerCase())) return undefined;
    return { constructorData: `0x${data.slice(linkedCreationCode.length)}` as Hex };
  }
  let initcode: Hex;
  if (strategy === 'create3') {
    const decoded = decodeCreate3Calldata(data);
    if (!decoded) return undefined;
    initcode = decoded.initcode;
  } else {
    if (data.length < 66) return undefined;
    initcode = sliceHex(data, 32);
  }
  if (!initcode.toLowerCase().startsWith(linkedCreationCode.toLowerCase())) return undefined;
  return { constructorData: `0x${initcode.slice(linkedCreationCode.length)}` as Hex };
}

export function effectiveSalt(strategy: DeployStrategy & { kind: 'create2' | 'create3' | 'plugin' }, chainId: number): Hex32 | undefined {
  return strategy.saltPerChain?.[String(chainId)] ?? strategy.salt;
}

/** Which calldata layout a deploy step's transaction uses. */
export function creationLayout(strategy: DeployStrategy | undefined): 'create' | 'create2' | 'create3' {
  return !strategy || strategy.kind === 'create' ? 'create' : strategy.kind === 'create3' ? 'create3' : 'create2';
}
