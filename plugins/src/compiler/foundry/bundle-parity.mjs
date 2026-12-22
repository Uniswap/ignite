// Bundle parity check against a real Foundry repo. For each artifact, build the
// forge verify-contract args with this plugin's own helpers, capture the
// standard JSON bundle, recompile it with the artifact's solc, and compare the
// deployed bytecode (CBOR metadata stripped) with the artifact. A match means an
// explorer verifies the bundle.
//
// Usage, after `npm run build` here and `forge build` in the target repo:
//   node bundle-parity.mjs ./dist/index.js <repo> <artifact path under out/> ...
// e.g. for Uniswap/contracts:
//   node bundle-parity.mjs ./dist/index.js ../contracts PoolManager.sol/PoolManager.json \
//     UniversalRouter.sol/UniversalRouter.json
// Exits non-zero if any artifact does not match.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.IGNITE_PLUGIN_BUILD = 'true';
const [pluginDist, repo, ...artifactPaths] = process.argv.slice(2);
const pluginUrl = new URL(pluginDist, `file://${process.cwd()}/`).href;
const { foundryVerifyArgs, parseFoundryStandardJsonInput, runWithConfigEnvPlaceholders, standardJsonSettingsMismatches } = await import(pluginUrl);
// Run forge exactly as the plugin does: from the repo, with config env
// placeholders filled on demand.
process.chdir(repo);

const cache = JSON.parse(fs.readFileSync(path.join(repo, 'cache/solidity-files-cache.json'), 'utf8'));
const svm = [path.join(os.homedir(), '.svm'), path.join(os.homedir(), 'Library/Application Support/svm')].find((dir) => fs.existsSync(dir));

// Solidity appends CBOR metadata whose length is the last two bytes.
const stripMetadata = (hex) => {
  const body = hex.replace(/^0x/, '');
  const length = parseInt(body.slice(-4), 16);
  return body.slice(0, body.length - 4 - length * 2);
};

let failures = 0;
for (const artifactPath of artifactPaths) {
  const artifact = JSON.parse(fs.readFileSync(path.join(repo, 'out', artifactPath), 'utf8'));
  const args = foundryVerifyArgs(artifactPath, artifact, cache);
  const [source, name] = args[2].split(/:(?=[^:]+$)/);
  const profile = args.includes('--compilation-profile') ? args[args.indexOf('--compilation-profile') + 1] : '(none)';
  // Same shape as the plugin's execCommand result; only the cwd differs
  // (the plugin runs forge in its container's /workspace).
  const runForge = async (forgeArgs, env) => {
    const run = spawnSync('forge', forgeArgs, { cwd: repo, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
    return run.status === 0
      ? { success: true, data: { stdout: run.stdout.trim(), stderr: run.stderr.trim(), exitCode: 0 } }
      : { success: false, error: { code: 'COMMAND_EXECUTION_FAILED', message: 'forge failed', details: { stdout: run.stdout?.trim() ?? '', stderr: run.stderr?.trim() ?? '', exitCode: run.status ?? 1 } } };
  };
  const { result, placeholders } = await runWithConfigEnvPlaceholders(args, runForge);
  if (!result.success) { failures += 1; console.log(`FORGE  ${name} ${String(result.error?.details?.stderr ?? result.error?.message).split('\n').filter((line) => line.startsWith('Error')).join(' ')}`); continue; }
  const input = parseFoundryStandardJsonInput(String(result.data?.stdout ?? result.data ?? ''));
  if (placeholders.length) console.log(`       placeholders: ${placeholders.join(', ')}`);
  const mismatches = standardJsonSettingsMismatches(artifact, input);
  const version = artifact.metadata.compiler.version.split('+')[0];
  const solc = path.join(svm, version, `solc-${version}`);
  input.settings.outputSelection = { [source]: { [name]: ['evm.deployedBytecode.object'] } };
  const output = JSON.parse(execFileSync(solc, ['--standard-json'], { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 }));
  const errors = (output.errors ?? []).filter((entry) => entry.severity === 'error');
  const compiled = output.contracts?.[source]?.[name]?.evm?.deployedBytecode?.object ?? '';
  const match = !errors.length && compiled.length > 0 && stripMetadata(compiled) === stripMetadata(artifact.deployedBytecode.object);
  if (!match) failures += 1;
  console.log(`${match ? 'MATCH ' : 'DIFFER'} ${name.padEnd(20)} profile=${profile.padEnd(14)} settingsMismatches=${mismatches.length} bytes=${stripMetadata(artifact.deployedBytecode.object).length / 2}${errors.length ? ` solcErrors=${errors.length}` : ''}`);
}
process.exit(failures ? 1 : 0);
