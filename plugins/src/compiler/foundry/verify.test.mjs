import assert from 'node:assert/strict';
import test from 'node:test';

// Avoid invoking the CLI entrypoint while importing the built helper.
process.env.IGNITE_PLUGIN_BUILD = 'true';
const { CONFIG_ENV_PLACEHOLDER, forgeErrorLine, standardJsonUsesPlaceholder, foundryCacheProfile, foundryFilesCachePath, foundryVerifyArgs, missingConfigEnvVar, runWithConfigEnvPlaceholders, standardJsonSettingsMismatches } = await import('./dist/index.js');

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

// solc 0.8.26 metadata for optimizer = true, optimizer_details = { yul = false }:
// the components differ from both presets, so it records details and no enabled.
const yulOffDetails = { peephole: true, inliner: true, jumpdestRemover: true, orderLiterals: true, deduplicate: true, cse: true, constantOptimizer: true, yul: false, simpleCounterForLoopUncheckedIncrement: true };
const yulOff = { optimizer: { runs: 777, details: yulOffDetails } };

test('accepts custom optimizer details that the metadata records without enabled', () => {
  // forge writes the same configuration as enabled plus the overridden keys.
  assert.deepEqual(standardJsonSettingsMismatches(artifact(yulOff), { settings: { optimizer: { enabled: true, runs: 777, details: { yul: false } } } }), []);
  // optimizer = false with optimizer_details = { yul = true } is recorded the same way.
  const yulOnly = { optimizer: { runs: 200, details: { peephole: true, inliner: false, jumpdestRemover: true, orderLiterals: false, deduplicate: false, cse: false, constantOptimizer: false, yul: true, yulDetails: { stackAllocation: true }, simpleCounterForLoopUncheckedIncrement: true } } };
  assert.deepEqual(standardJsonSettingsMismatches(artifact(yulOnly), { settings: { optimizer: { enabled: false, runs: 200, details: { yul: true } } } }), []);
  // Details that leave the preset unchanged keep enabled in the metadata.
  assert.deepEqual(standardJsonSettingsMismatches(artifact({ optimizer: { enabled: true, runs: 777 } }), { settings: { optimizer: { enabled: true, runs: 777, details: { yul: true } } } }), []);
});

test('still compares runs when the metadata records optimizer details', () => {
  assert.deepEqual(standardJsonSettingsMismatches(artifact(yulOff), { settings: { optimizer: { enabled: true, runs: 200, details: { yul: false } } } }), [
    'optimizer.runs: artifact 777, standard JSON 200',
  ]);
});

test('reports optimizer components that differ from the artifact', () => {
  // The bundle dropped optimizer_details: yul comes back on.
  assert.deepEqual(standardJsonSettingsMismatches(artifact(yulOff), { settings: { optimizer: { enabled: true, runs: 777 } } }), [
    'optimizer.details.yul: artifact false, standard JSON true',
  ]);
  // The bundle turned the optimizer off: every stage beyond the minimal preset differs.
  assert.deepEqual(standardJsonSettingsMismatches(artifact(yulOff), { settings: { optimizer: { enabled: false, runs: 777, details: { yul: false } } } }), [
    'optimizer.details.inliner: artifact true, standard JSON false',
    'optimizer.details.orderLiterals: artifact true, standard JSON false',
    'optimizer.details.deduplicate: artifact true, standard JSON false',
    'optimizer.details.cse: artifact true, standard JSON false',
    'optimizer.details.constantOptimizer: artifact true, standard JSON false',
  ]);
  // A plain enabled mismatch is still reported as such.
  assert.deepEqual(standardJsonSettingsMismatches(artifact({ optimizer: { enabled: true, runs: 200 } }), { settings: { optimizer: { enabled: false, runs: 200 } } }), [
    'optimizer.enabled: artifact true, standard JSON false',
  ]);
  // Details added to a preset artifact are caught too.
  assert.deepEqual(standardJsonSettingsMismatches(artifact({ optimizer: { enabled: true, runs: 200 } }), { settings: { optimizer: { enabled: true, runs: 200, details: { yul: false } } } }), [
    'optimizer.details.yul: artifact true, standard JSON false',
  ]);
});

// forge 1.8.3 builds of foundry.toml optimizer = true, optimizer_runs = 200
// plus the optimizer_details named below, as recorded in the artifact metadata
// and printed by verify-contract --show-standard-json-input.
const solc0816 = '0.5.16+commit.9c3226ce';
const presetDetails = { peephole: true, inliner: true, jumpdestRemover: true, orderLiterals: true, deduplicate: true, cse: true, constantOptimizer: true, yul: true, simpleCounterForLoopUncheckedIncrement: true };
const stepsU = { optimizer: { runs: 200, details: { ...presetDetails, yulDetails: { stackAllocation: true, optimizerSteps: 'u:fDnTOcmuO' } } } };

test('accepts an optimizerSteps sequence the metadata records with the default cleanup steps', () => {
  // { yulDetails = { optimizerSteps = "u" } } on solc 0.8.26.
  assert.deepEqual(standardJsonSettingsMismatches(artifact(stepsU), { settings: { optimizer: { enabled: true, runs: 200, details: { yulDetails: { optimizerSteps: 'u' } } } } }), []);
  // An explicit cleanup sequence is recorded as given.
  assert.deepEqual(standardJsonSettingsMismatches(artifact(stepsU), { settings: { optimizer: { enabled: true, runs: 200, details: { yulDetails: { optimizerSteps: 'u:fDnTOcmuO' } } } } }), []);
  // 0.8.22 to 0.8.25 append fDnTOcmu; 0.8.18 to 0.8.21 append fDnTOc.
  const stepsU25 = { optimizer: { runs: 200, details: { ...presetDetails, yulDetails: { stackAllocation: true, optimizerSteps: 'u:fDnTOcmu' } } } };
  assert.deepEqual(standardJsonSettingsMismatches(artifact(stepsU25, '0.8.25+commit.b61c2a91'), { settings: { optimizer: { enabled: true, runs: 200, details: { yulDetails: { optimizerSteps: 'u' } } } } }), []);
  const { simpleCounterForLoopUncheckedIncrement, ...presetDetails0819 } = presetDetails;
  const stepsU19 = { optimizer: { runs: 200, details: { ...presetDetails0819, yulDetails: { stackAllocation: true, optimizerSteps: 'u:fDnTOc' } } } };
  assert.deepEqual(standardJsonSettingsMismatches(artifact(stepsU19, '0.8.19+commit.7dd6d404'), { settings: { optimizer: { enabled: true, runs: 200, details: { yulDetails: { optimizerSteps: 'u' } } } } }), []);
  // Before 0.8.18 the sequence is recorded unchanged.
  const stepsU17 = { optimizer: { runs: 200, details: { ...presetDetails0819, yulDetails: { stackAllocation: true, optimizerSteps: 'u' } } } };
  assert.deepEqual(standardJsonSettingsMismatches(artifact(stepsU17, '0.8.17+commit.8df45f5f'), { settings: { optimizer: { enabled: true, runs: 200, details: { yulDetails: { optimizerSteps: 'u' } } } } }), []);
});

test('reports an optimizerSteps sequence that differs from the artifact', () => {
  assert.deepEqual(standardJsonSettingsMismatches(artifact(stepsU), { settings: { optimizer: { enabled: true, runs: 200, details: { yulDetails: { optimizerSteps: 'dhfoDgvulfnTUtnIf' } } } } }), [
    'optimizer.details.yulDetails.optimizerSteps: artifact u:fDnTOcmuO, standard JSON dhfoDgvulfnTUtnIf:fDnTOcmuO',
  ]);
  // A different cleanup sequence is a different build too.
  assert.deepEqual(standardJsonSettingsMismatches(artifact(stepsU), { settings: { optimizer: { enabled: true, runs: 200, details: { yulDetails: { optimizerSteps: 'u:' } } } } }), [
    'optimizer.details.yulDetails.optimizerSteps: artifact u:fDnTOcmuO, standard JSON u:',
  ]);
});

test('uses the optimizer preset of the artifact compiler version', () => {
  // solc 0.5.x leaves the Yul optimizer out of the enabled preset, so
  // { yul = false } keeps the metadata at enabled: true.
  assert.deepEqual(standardJsonSettingsMismatches(artifact({ optimizer: { enabled: true, runs: 200 } }, solc0816), { settings: { optimizer: { enabled: true, runs: 200, details: { yul: false } } } }), []);
  // { yul = true } on 0.5.16 records details, without inliner or simpleCounterForLoopUncheckedIncrement.
  const yulOn0516 = { optimizer: { runs: 200, details: { peephole: true, jumpdestRemover: true, orderLiterals: true, deduplicate: true, cse: true, constantOptimizer: true, yul: true, yulDetails: { stackAllocation: true } } } };
  assert.deepEqual(standardJsonSettingsMismatches(artifact(yulOn0516, solc0816), { settings: { optimizer: { enabled: true, runs: 200, details: { yul: true } } } }), []);
  // Each is refused against the other's bundle.
  assert.deepEqual(standardJsonSettingsMismatches(artifact({ optimizer: { enabled: true, runs: 200 } }, solc0816), { settings: { optimizer: { enabled: true, runs: 200, details: { yul: true } } } }), [
    'optimizer.details.yul: artifact false, standard JSON true',
  ]);
  assert.deepEqual(standardJsonSettingsMismatches(artifact(yulOn0516, solc0816), { settings: { optimizer: { enabled: true, runs: 200 } } }), [
    'optimizer.details.yul: artifact true, standard JSON false',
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

test('reads the files cache from a custom cache_path', () => {
  assert.equal(foundryFilesCachePath('/workspace', 'cache'), '/workspace/cache/solidity-files-cache.json');
  assert.equal(foundryFilesCachePath('/workspace', 'foundry-cache'), '/workspace/foundry-cache/solidity-files-cache.json');
});
