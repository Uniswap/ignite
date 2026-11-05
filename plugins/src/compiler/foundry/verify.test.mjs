import assert from 'node:assert/strict';
import test from 'node:test';

// Avoid invoking the CLI entrypoint while importing the built helper.
process.env.IGNITE_PLUGIN_BUILD = 'true';
const { foundryCacheProfile, foundryVerifyArgs, missingConfigEnvVar, standardJsonSettingsMismatches } = await import('./dist/index.js');

function artifact(settings, version = '0.8.26+commit.8a97fa7a') {
  return {
    abi: [],
    bytecode: { object: '0x6000' },
    metadata: {
      compiler: { version },
      settings: { compilationTarget: { 'src/pkgs/v4-core/src/PoolManager.sol': 'PoolManager' }, ...settings },
    },
  };
}

const viaIr = { optimizer: { enabled: true, runs: 44444444 }, viaIR: true, evmVersion: 'cancun' };

test('names the artifact compiler and, for profile variants, its compilation profile', () => {
  const head = ['verify-contract', '0x0000000000000000000000000000000000000000', 'src/pkgs/v4-core/src/PoolManager.sol:PoolManager', '--show-standard-json-input', '--compiler-version', 'v0.8.26+commit.8a97fa7a'];
  assert.deepEqual(foundryVerifyArgs('out/PoolManager.sol/PoolManager.json', artifact(viaIr)), head);
  assert.deepEqual(
    foundryVerifyArgs('out/PoolManager.sol/PoolManager.0.8.26.v4.json', artifact(viaIr)),
    [...head, '--compilation-profile', 'v4'],
  );
  assert.deepEqual(
    foundryVerifyArgs('out/PoolManager.sol/PoolManager.v4-posm.json', artifact(viaIr)),
    [...head, '--compilation-profile', 'v4-posm'],
  );
  assert.equal(foundryVerifyArgs('out/PoolManager.sol/PoolManager.json', { abi: [], bytecode: { object: '0x' } }), null);
});

test('reads the profile of a plain-named artifact from the Foundry files cache', () => {
  // compilation_restrictions route PoolManager only through the v4 profile, yet
  // its artifact keeps the plain name; the interface is built under several.
  const cache = { files: {
    'src/pkgs/v4-core/src/PoolManager.sol': { artifacts: { PoolManager: { '0.8.26': { v4: { path: 'PoolManager.sol/PoolManager.json' } } } } },
    'src/pkgs/v4-core/src/interfaces/IPoolManager.sol': { artifacts: { IPoolManager: { '0.8.26': {
      default: { path: 'interfaces/IPoolManager.sol/IPoolManager.0.8.26.json' },
      v4: { path: 'IPoolManager.sol/IPoolManager.0.8.26.v4.json' },
    } } } },
  } };
  assert.equal(foundryCacheProfile(cache, 'out/PoolManager.sol/PoolManager.json', 'src/pkgs/v4-core/src/PoolManager.sol', 'PoolManager'), 'v4');
  assert.equal(foundryCacheProfile(cache, 'out/interfaces/IPoolManager.sol/IPoolManager.0.8.26.json', 'src/pkgs/v4-core/src/interfaces/IPoolManager.sol', 'IPoolManager'), 'default');
  assert.equal(foundryCacheProfile(cache, 'out/Other.sol/Other.json', 'src/Other.sol', 'Other'), undefined);
  assert.equal(foundryCacheProfile(null, 'out/PoolManager.sol/PoolManager.json', 'src/pkgs/v4-core/src/PoolManager.sol', 'PoolManager'), undefined);
  assert.deepEqual(
    foundryVerifyArgs('out/PoolManager.sol/PoolManager.json', artifact(viaIr), cache).slice(-2),
    ['--compilation-profile', 'v4'],
  );
});

test('accepts a standard JSON input built with the artifact settings', () => {
  assert.deepEqual(standardJsonSettingsMismatches(artifact(viaIr), { settings: { ...viaIr, libraries: {} } }), []);
  // Optimizer runs are irrelevant when the optimizer is off.
  const off = { optimizer: { enabled: false, runs: 200 } };
  assert.deepEqual(standardJsonSettingsMismatches(artifact(off), { settings: { optimizer: { enabled: false, runs: 1 } } }), []);
});

test('reports every setting where the standard JSON input diverges from the artifact', () => {
  const legacy = { optimizer: { enabled: true, runs: 200 }, viaIR: false, evmVersion: 'paris' };
  assert.deepEqual(standardJsonSettingsMismatches(artifact(viaIr), { settings: legacy }), [
    'optimizer.runs: artifact 44444444, standard JSON 200',
    'viaIR: artifact true, standard JSON false',
    'evmVersion: artifact cancun, standard JSON paris',
  ]);
});

test('extracts the unset variable forge names when foundry.toml interpolation fails', () => {
  const stderr = 'Error: environment variable `TENDERLY_PUBLIC_RPC_URL` not found\n\nContext:\n- environment variable not found';
  assert.equal(missingConfigEnvVar(stderr), 'TENDERLY_PUBLIC_RPC_URL');
  assert.equal(missingConfigEnvVar('Error: Compiler run failed'), undefined);
});
