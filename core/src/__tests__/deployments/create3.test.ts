import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { keccak256, sliceHex, type Hex } from 'viem';
import { CREATEX_ADDRESS, type Hex32 } from '@ignite/api';
import { decomposeCreationCalldata } from '../../deployments/create2.js';
import {
  CREATEX_PROXY_INITCODE_HASH,
  create3Calldata,
  createXSaltMode,
  decodeCreate3Calldata,
  guardCreateXSalt,
  predictCreate3Address,
  predictPlanCreate3Address,
} from '../../deployments/create3.js';

const SIGNER = '0x2179a60856E37dfeAacA0ab043B931fE224b27B6' as Hex;
const UR_SALT =
  '0x2179a60856e37dfeaaca0ab043b931fe224b27b6008dcec3df9aa80101000000' as Hex32;
const UR_ADDRESS = '0x00000000658BB5363E5Fba7cA0b86AF6557B50cB';
const UR_TX = JSON.parse(
  readFileSync(
    new URL('./fixtures/ur-2.3.0-create3-avalanche.json', import.meta.url),
    'utf8'
  )
) as {
  chainId: number;
  from: Hex;
  to: Hex;
  input: Hex;
  creationCodeLength: number;
  constructorArgs: Hex;
};

// Expected addresses come from eth_call deployCreate3(salt, 0x60ff60005360016000f3)
// from SIGNER against CreateX on Avalanche (43114) and Ethereum (1).
const TAIL = '00000000000000000000ab';
const VECTORS: Array<{
  name: string;
  salt: Hex32;
  byChain: Record<number, string>;
}> = [
  {
    name: 'sender + cross-chain protection',
    salt: `${SIGNER.toLowerCase()}01${TAIL}` as Hex32,
    byChain: {
      43114: '0x5FE68738197367FE42eae62E1aBa19d3bB19a09A',
      1: '0xddF45a7FbB2Cedc4225a12535690D49f8DeDf401',
    },
  },
  {
    name: 'sender only',
    salt: `${SIGNER.toLowerCase()}00${TAIL}` as Hex32,
    byChain: {
      43114: '0x191916DC40FFD1bD7AC35F32286A2A38116BD694',
      1: '0x191916DC40FFD1bD7AC35F32286A2A38116BD694',
    },
  },
  {
    name: 'zero + cross-chain protection',
    salt: `0x${'00'.repeat(20)}01${TAIL}` as Hex32,
    byChain: {
      43114: '0xEFbaFb6c155910FceEb0c4c1dFEa5dAfFDc68643',
      1: '0x5562f699a0c09F9024CCC40758e5C2541e429e58',
    },
  },
  {
    name: 'zero without protection',
    salt: `0x${'00'.repeat(20)}00${TAIL}` as Hex32,
    byChain: {
      43114: '0xF84Ccf6951E683d67A5F8f0BBC7197D77899876E',
      1: '0xF84Ccf6951E683d67A5F8f0BBC7197D77899876E',
    },
  },
  {
    name: 'other address, flag 0x00',
    salt: `0x${'11'.repeat(20)}00000000000000000000ab01` as Hex32,
    byChain: {
      43114: '0x867c6CFDf641EEf951Ca76eb4C854bb2fDe13A76',
      1: '0x867c6CFDf641EEf951Ca76eb4C854bb2fDe13A76',
    },
  },
  {
    name: 'other address, flag 0x01',
    salt: `0x${'11'.repeat(20)}01${TAIL}` as Hex32,
    byChain: {
      43114: '0x57F8ee75f6e716b912Ef6b4c20b4B0127A3Ea0Dc',
      1: '0x57F8ee75f6e716b912Ef6b4c20b4B0127A3Ea0Dc',
    },
  },
  {
    name: 'other address, flag 0xff',
    salt: `0x${'11'.repeat(20)}ff${TAIL}` as Hex32,
    byChain: {
      43114: '0x1721749DAEe2f43846c7EB57D3AAE08a71579D39',
      1: '0x1721749DAEe2f43846c7EB57D3AAE08a71579D39',
    },
  },
];

describe('CreateX CREATE3 prediction', () => {
  it('uses the proxy initcode hash CreateX hardcodes', () => {
    expect(keccak256('0x67363d3d37363d34f03d5260086018f3')).toBe(
      CREATEX_PROXY_INITCODE_HASH
    );
  });

  it('reproduces the Universal Router 2.3.0 address on every chain', () => {
    for (const chainId of [1, 10, 130, 8453, 42161, 43114])
      expect(predictCreate3Address(UR_SALT, SIGNER, chainId)).toBe(UR_ADDRESS);
  });

  it.each(VECTORS)('matches CreateX for $name', ({ salt, byChain }) => {
    for (const [chainId, address] of Object.entries(byChain))
      expect(predictCreate3Address(salt, SIGNER, Number(chainId))).toBe(
        address
      );
  });

  it('reproduces the address pre-mined for the next Universal Router release', () => {
    // Expected value from CreateX computeCreate3Address on Ethereum.
    const salt =
      '0x2179a60856e37dfeaaca0ab043b931fe224b27b6009d300a9998a00100000009' as Hex32;
    for (const chainId of [1, 8453, 43114])
      expect(predictCreate3Address(salt, SIGNER, chainId)).toBe(
        '0x000000006437CD66E942A0c21184F4d1cc196423'
      );
  });

  it('rejects the salts CreateX reverts on with InvalidSalt', () => {
    expect(() =>
      guardCreateXSalt(`${SIGNER.toLowerCase()}02${TAIL}` as Hex32, SIGNER, 1)
    ).toThrow(/byte 21/);
    expect(() =>
      guardCreateXSalt(`0x${'00'.repeat(20)}02${TAIL}` as Hex32, SIGNER, 1)
    ).toThrow(/byte 21/);
  });

  it('reads the salt mode relative to the caller', () => {
    expect(createXSaltMode(UR_SALT, SIGNER)).toEqual({
      sender: 'msg-sender',
      redeployProtection: false,
    });
    expect(
      createXSaltMode(UR_SALT, '0x0000000000000000000000000000000000000001')
    ).toEqual({ sender: 'random', redeployProtection: false });
  });

  it('blocks a sender-bound salt whose first 20 bytes are not the signer', () => {
    expect(() =>
      predictPlanCreate3Address(
        'router',
        UR_SALT,
        '0x0000000000000000000000000000000000000001',
        1
      )
    ).toThrow(
      expect.objectContaining({ code: 'CREATE3_SALT_SENDER_MISMATCH' })
    );
    expect(() =>
      predictPlanCreate3Address('router', UR_SALT, undefined, 1)
    ).toThrow(expect.objectContaining({ code: 'CREATE3_SIGNER_REQUIRED' }));
    expect(predictPlanCreate3Address('router', UR_SALT, SIGNER, 1)).toBe(
      UR_ADDRESS
    );
  });

  it('allows an open salt without a signer', () => {
    const open = VECTORS[3]!;
    expect(predictPlanCreate3Address('x', open.salt, undefined, 1)).toBe(
      open.byChain[1]
    );
  });
});

describe('deployCreate3 calldata', () => {
  it('round-trips through the 0x9c36a286 selector', () => {
    const data = create3Calldata(UR_SALT, '0x6000600055');
    expect(data.slice(0, 10)).toBe('0x9c36a286');
    expect(decodeCreate3Calldata(data)).toEqual({
      salt: UR_SALT,
      initcode: '0x6000600055',
    });
  });

  it('decodes the real Universal Router 2.3.0 deploy and recovers its constructor args', () => {
    expect(UR_TX.to.toLowerCase()).toBe(CREATEX_ADDRESS.toLowerCase());
    const decoded = decodeCreate3Calldata(UR_TX.input)!;
    expect(decoded.salt).toBe(UR_SALT);
    expect(predictCreate3Address(decoded.salt, UR_TX.from, UR_TX.chainId)).toBe(
      UR_ADDRESS
    );
    const creationCode = sliceHex(
      decoded.initcode,
      0,
      UR_TX.creationCodeLength
    );
    expect(
      decomposeCreationCalldata(UR_TX.input, creationCode, 'create3')
    ).toEqual({ constructorData: UR_TX.constructorArgs });
    // Rebuilding the calldata from its parts gives back the broadcast input.
    expect(create3Calldata(decoded.salt, decoded.initcode)).toBe(UR_TX.input);
  });

  it('refuses calldata whose initcode does not start with the linked creation code', () => {
    expect(
      decomposeCreationCalldata(
        create3Calldata(UR_SALT, '0x6000600055'),
        '0x6001',
        'create3'
      )
    ).toBeUndefined();
    expect(
      decomposeCreationCalldata('0xdeadbeef', '0x6000', 'create3')
    ).toBeUndefined();
  });
});
