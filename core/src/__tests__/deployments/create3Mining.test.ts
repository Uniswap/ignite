import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CREATEX_ADDRESS, type MineCreate3SaltRequest } from '@ignite/api';
import {
  benchmarkCreate3Salt,
  checkMinedSalt,
  mineCreate3Salt,
  type ExecutePlugin,
} from '../../deployments/create3Mining.js';
import { predictCreate3Address } from '../../deployments/create3.js';
import { createDeploymentTypeHandlers } from '../../api/deploymentTypes.js';
import {
  Create3SaltmillPlugin,
  parseBenchmark,
  parseHit,
  saltmillArgs,
} from '../../../../plugins/src/deployment-type/create3-saltmill/index.ts';

const SIGNER = '0x2179a60856E37dfeAacA0ab043B931fE224b27B6';
const IMAGE = 'ignite/deployment-type_create3-saltmill:latest';
const request: MineCreate3SaltRequest = {
  prefix: '00',
  protection: 'sender',
  caller: SIGNER,
  chainId: 1,
};

// A salt saltmill mined for SIGNER with --prefix 00; CreateX's eth_call
// deployCreate3 from SIGNER on Ethereum returns the same address.
const MINED = {
  salt: '0x2179a60856e37dfeaaca0ab043b931fe224b27b6006215144900000000000001',
  predictedAddress: '0x005769cE0920A1D5Ff4Ae395b1A3914912eEa10f',
};

function fakeSaltmill(script: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'saltmill-'));
  const bin = path.join(dir, 'saltmill');
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function imageAvailable(): boolean {
  return (
    spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' })
      .status === 0
  );
}

describe('mined salt checks', () => {
  it('accepts a salt whose layout, address and prefix all check out', () => {
    expect(checkMinedSalt(request, MINED.salt, MINED.predictedAddress)).toEqual(
      MINED
    );
  });

  it('rejects a miner that reports the wrong address', () => {
    expect(() =>
      checkMinedSalt(
        request,
        MINED.salt,
        '0x0000000000000000000000000000000000000001'
      )
    ).toThrow(expect.objectContaining({ code: 'CREATE3_MINE_MISMATCH' }));
  });

  it('rejects a salt with a different protection than requested', () => {
    expect(() =>
      checkMinedSalt(
        { ...request, protection: 'sender-chain' },
        MINED.salt,
        MINED.predictedAddress
      )
    ).toThrow(expect.objectContaining({ code: 'CREATE3_MINE_INVALID' }));
    const open = `0x${'00'.repeat(20)}00${'00'.repeat(10)}01`;
    expect(() =>
      checkMinedSalt(
        request,
        open,
        predictCreate3Address(open as `0x${string}`, SIGNER, 1)
      )
    ).toThrow(expect.objectContaining({ code: 'CREATE3_MINE_INVALID' }));
  });

  it('rejects an address that misses the prefix', () => {
    expect(() =>
      checkMinedSalt(
        { ...request, prefix: 'ff' },
        MINED.salt,
        MINED.predictedAddress
      )
    ).toThrow(/does not start with 0xff/);
  });
});

describe('mining job', () => {
  it('runs the plugin as a CreateX miner and streams its output', async () => {
    const execute = vi.fn<ExecutePlugin>(async (_id, _op, _options, opts) => {
      opts.onOutput?.('1s: 4.10 thousand salts tried, 4.3 M/s, 1 found\n');
      return { success: true, data: { ...MINED, notes: [] } };
    });
    const log = vi.fn();
    await expect(
      mineCreate3Salt(execute, request, {
        log,
        signal: new AbortController().signal,
      })
    ).resolves.toEqual(MINED);
    expect(execute).toHaveBeenCalledWith(
      'create3-saltmill',
      'prepareDeployment',
      {
        chainId: 1,
        initcode: '0x',
        proxyAddress: CREATEX_ADDRESS,
        params: { prefix: '00', protection: 'sender', caller: SIGNER },
      },
      expect.objectContaining({ chainScope: 'none' })
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining('salts tried'));
  });

  it('passes the cancel signal through and surfaces the abort', async () => {
    const controller = new AbortController();
    const execute: ExecutePlugin = (_id, _op, _options, opts) =>
      new Promise((_resolve, reject) =>
        opts.signal?.addEventListener(
          'abort',
          () => reject(new Error('cancelled')),
          { once: true }
        )
      );
    const pending = mineCreate3Salt(execute, request, {
      log: () => undefined,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toThrow('cancelled');
  });

  it('reads the benchmark rate from the plugin note', async () => {
    const execute: ExecutePlugin = async () => ({
      success: true,
      data: {
        salt: `0x${'0'.repeat(64)}`,
        predictedAddress: `0x${'0'.repeat(40)}`,
        notes: ['salts_per_second=66404916'],
      },
    });
    await expect(benchmarkCreate3Salt(execute)).resolves.toBe(66404916);
  });
});

describe('create3-saltmill plugin', () => {
  it('builds the saltmill flags for each protection mode', () => {
    const base = { prefix: '0000', chainId: 10, timeLimitSeconds: 60 };
    expect(
      saltmillArgs({ ...base, protection: 'sender', caller: SIGNER })
    ).toEqual([
      '--scheme',
      'create3',
      '--compute',
      'cpu',
      '--prefix',
      '0000',
      '--time-limit',
      '60',
      '--caller',
      SIGNER,
    ]);
    expect(
      saltmillArgs({ ...base, protection: 'sender-chain', caller: SIGNER })
    ).toContain('--chain-id');
    expect(saltmillArgs({ ...base, protection: 'open' })).toEqual(
      expect.arrayContaining(['--guard', 'createx-open'])
    );
    expect(saltmillArgs({ ...base, protection: 'open-chain' })).toEqual(
      expect.arrayContaining(['--guard', 'createx-open', '--chain-id', '10'])
    );
  });

  it('parses the saltmill hit line and benchmark JSON', () => {
    expect(parseHit(`${MINED.salt} ${MINED.predictedAddress}\n`)).toEqual({
      salt: MINED.salt,
      predictedAddress: MINED.predictedAddress,
    });
    expect(parseHit('nothing here')).toBeUndefined();
    expect(
      parseBenchmark(
        '{"seconds":2,"results":[{"scheme":"create3","compute":"cpu","salts_per_second":66404916.2,"error":null,"miners":"14 threads"}]}'
      )
    ).toBe(66404916.2);
  });

  it('refuses to act as a CREATE2 deployment type', async () => {
    const result = await new Create3SaltmillPlugin().prepareDeployment({
      chainId: 1,
      initcode: '0x',
      proxyAddress: '0x4e59b44847b379578588920cA78FbF26c0B4956C',
      params: { prefix: '00', caller: SIGNER },
    });
    expect(result).toMatchObject({
      success: false,
      error: { code: 'CREATE3_ONLY' },
    });
  });

  it('runs saltmill and returns its hit (fixture binary in saltmill output format)', async () => {
    const previous = process.env.SALTMILL_BIN;
    process.env.SALTMILL_BIN = fakeSaltmill(
      `echo "1 hit(s) after 4.10 thousand salts in 0.0s (4.3 M/s average)" >&2\necho "${MINED.salt} ${MINED.predictedAddress}"`
    );
    try {
      const result = await new Create3SaltmillPlugin().prepareDeployment({
        chainId: 1,
        initcode: '0x',
        proxyAddress: CREATEX_ADDRESS,
        params: { prefix: '00', protection: 'sender', caller: SIGNER },
      });
      expect(result).toEqual({
        success: true,
        data: {
          ...MINED,
          notes: [
            '1 hit(s) after 4.10 thousand salts in 0.0s (4.3 M/s average)',
          ],
        },
      });
    } finally {
      if (previous === undefined) delete process.env.SALTMILL_BIN;
      else process.env.SALTMILL_BIN = previous;
    }
  });

  it.skipIf(!imageAvailable())(
    'mines a 2-hex-zero salt with real saltmill in the plugin image that core prediction agrees with',
    () => {
      const bundle = path.resolve(
        import.meta.dirname,
        '../../../../plugins/src/deployment-type/create3-saltmill/dist'
      );
      const options = JSON.stringify({
        chainId: 1,
        initcode: '0x',
        proxyAddress: CREATEX_ADDRESS,
        params: { prefix: '00', protection: 'sender', caller: SIGNER },
      });
      const stdout = execFileSync(
        'docker',
        [
          'run',
          '--rm',
          '-i',
          '-v',
          `${bundle}:/p:ro`,
          IMAGE,
          'node',
          '/p/index.js',
          'prepareDeployment',
        ],
        { input: options, encoding: 'utf8', timeout: 120_000 }
      );
      const framed =
        /<<<IGNITE_RESULT_BEGIN>>>(.*)<<<IGNITE_RESULT_END>>>/s.exec(
          stdout
        )?.[1];
      const result = JSON.parse(framed!) as {
        success: boolean;
        data: { salt: string; predictedAddress: string };
      };
      expect(result.success).toBe(true);
      expect(
        checkMinedSalt(
          request,
          result.data.salt,
          result.data.predictedAddress
        ).predictedAddress.slice(2, 4)
      ).toBe('00');
    },
    180_000
  );
});

describe('create3 mining routes', () => {
  const reply = () => {
    const sent: { status?: number; body?: unknown } = {};
    const value = {
      status: (code: number) => {
        sent.status = code;
        return value;
      },
      send: (body: unknown) => {
        sent.body = body;
        return value;
      },
    };
    return { value, sent };
  };

  it('measures the rate once and shares it across callers', async () => {
    const execute = vi.fn<ExecutePlugin>(async () => ({
      success: true,
      data: {
        salt: `0x${'0'.repeat(64)}`,
        predictedAddress: `0x${'0'.repeat(40)}`,
        notes: ['salts_per_second=1000'],
      },
    }));
    const handlers = createDeploymentTypeHandlers({
      execute,
      jobs: { start: vi.fn(), list: vi.fn(() => []) } as never,
    });
    const first = reply();
    const second = reply();
    await Promise.all([
      handlers.benchmarkCreate3Salt({} as never, first.value as never),
      handlers.benchmarkCreate3Salt({} as never, second.value as never),
    ]);
    await handlers.benchmarkCreate3Salt({} as never, reply().value as never);
    expect(execute).toHaveBeenCalledOnce();
    expect(second.sent.body).toEqual({ data: { saltsPerSecond: 1000 } });
  });

  it('refuses to benchmark while mining with a 409', async () => {
    const execute = vi.fn<ExecutePlugin>();
    const handlers = createDeploymentTypeHandlers({ execute, jobs: { start: vi.fn(), list: vi.fn(() => [{ id: 'busy', type: 'create3.mine' }]) } as never });
    const response = reply();
    await handlers.benchmarkCreate3Salt({} as never, response.value as never);
    expect(response.sent).toMatchObject({ status: 409, body: { code: 'CREATE3_MINE_BUSY' } });
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses a second mining job while one is running', async () => {
    const start = vi.fn(() => ({ id: 'new' }));
    const handlers = createDeploymentTypeHandlers({
      execute: vi.fn(),
      jobs: {
        start,
        list: vi.fn(() => [{ id: 'busy', type: 'create3.mine' }]),
      } as never,
    });
    const response = reply();
    await handlers.mineCreate3Salt(
      { body: request } as never,
      response.value as never
    );
    expect(response.sent).toMatchObject({
      status: 409,
      body: { code: 'CREATE3_MINE_BUSY', details: { jobId: 'busy' } },
    });
    expect(start).not.toHaveBeenCalled();
  });
});
