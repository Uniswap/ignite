import assert from 'node:assert/strict';
import test from 'node:test';

// Avoid invoking the CLI entrypoint while importing the built helper.
process.env.IGNITE_PLUGIN_BUILD = 'true';
const { CONFIG_ENV_PLACEHOLDER, forgeErrorLine, standardJsonUsesPlaceholder, foundryCacheProfile, foundryVerifyArgs, missingConfigEnvVar, runWithConfigEnvPlaceholders, standardJsonSettingsMismatches } = await import('./dist/index.js');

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
  const defaultCache = { files: { 'src/pkgs/v4-core/src/PoolManager.sol': { artifacts: { PoolManager: { '0.8.26': { default: { path: 'PoolManager.sol/PoolManager.json' } } } } } } };
  assert.deepEqual(
    foundryVerifyArgs('out/PoolManager.sol/PoolManager.json', artifact(viaIr), defaultCache).slice(-2),
    ['--compilation-profile', 'default'],
  );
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
  const legacy = { optimizer: { enabled: true, runs: 200 }, viaIR: false, evmVersion: 'paris', metadata: { bytecodeHash: 'none' } };
  assert.deepEqual(standardJsonSettingsMismatches(artifact(viaIr), { settings: legacy }), [
    'optimizer.runs: artifact 44444444, standard JSON 200',
    'viaIR: artifact true, standard JSON false',
    'evmVersion: artifact cancun, standard JSON paris',
    'metadata.bytecodeHash: artifact ipfs, standard JSON none',
  ]);
});

test('extracts the unset variable forge names when foundry.toml interpolation fails', () => {
  const stderr = 'Error: environment variable `TENDERLY_PUBLIC_RPC_URL` not found\n\nContext:\n- environment variable not found';
  assert.equal(missingConfigEnvVar(stderr), 'TENDERLY_PUBLIC_RPC_URL');
  assert.equal(missingConfigEnvVar('Error: Compiler run failed'), undefined);
});

const missing = (name) => ({ success: false, error: { details: { stderr: `Error: environment variable \`${name}\` not found` } } });

test('fills each unset config variable forge names, then succeeds', async () => {
  const seen = [];
  const responses = [missing('A'), missing('B'), { success: true, data: { stdout: '{}' } }];
  const { result, placeholders } = await runWithConfigEnvPlaceholders(['verify-contract'], async (_args, env) => {
    seen.push({ ...env });
    return responses.shift();
  });
  assert.equal(result.success, true);
  assert.deepEqual(placeholders, ['A', 'B']);
  assert.deepEqual(seen, [{}, { A: CONFIG_ENV_PLACEHOLDER }, { A: CONFIG_ENV_PLACEHOLDER, B: CONFIG_ENV_PLACEHOLDER }]);
});

test('stops when forge repeats a filled variable or fails for another reason', async () => {
  let calls = 0;
  const repeated = await runWithConfigEnvPlaceholders([], async () => { calls += 1; return missing('A'); });
  assert.equal(repeated.result.success, false);
  assert.equal(calls, 2);
  calls = 0;
  const other = await runWithConfigEnvPlaceholders([], async () => { calls += 1; return { success: false, error: { details: { stderr: 'Error: Compiler run failed' } } }; });
  assert.equal(other.result.success, false);
  assert.deepEqual(other.placeholders, []);
  assert.equal(calls, 1);
});

test('gives up after a bounded number of distinct placeholders', async () => {
  let calls = 0;
  const { result, placeholders } = await runWithConfigEnvPlaceholders([], async () => { calls += 1; return missing(`V${calls}`); });
  assert.equal(result.success, false);
  assert.equal(placeholders.length, 16);
  assert.equal(calls, 17);
});

test('refuses standard JSON input that carries a config placeholder', () => {
  assert.equal(standardJsonUsesPlaceholder({ settings: { libraries: { 'src/L.sol': { L: CONFIG_ENV_PLACEHOLDER } } } }, ['LIB']), true);
  assert.equal(standardJsonUsesPlaceholder({ settings: {} }, ['TENDERLY_ACCESS_KEY']), false);
  assert.equal(standardJsonUsesPlaceholder({ settings: { note: CONFIG_ENV_PLACEHOLDER } }, []), false);
});

test('extracts the forge error line for the bundle failure message', () => {
  const stderr = '\u001b[2m2026\u001b[0m \u001b[31mERROR\u001b[0m sources: missing\nError: \u001b[31mcompilation profile `v9` not found\u001b[0m\n\nContext:';
  assert.equal(forgeErrorLine(stderr), 'Error: compilation profile `v9` not found');
  assert.equal(forgeErrorLine('warning only'), undefined);
});
