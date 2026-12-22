// MVP Foundry Detection Plugin
import { promises as fs } from "fs";
import { basename, dirname, join } from "path";
import { parse as parseToml } from "smol-toml";
import {
  CompilerPlugin,
  PluginType,
  type PluginMetadata,
  type DetectionResult,
  type PluginResponse,
  type CompilerOperation,
  type NoResult,
  type ArtifactListResult,
  type ArtifactLocation,
  type GetArtifactDataOptions,
  type ArtifactData,
  type GetVerificationBundleOptions,
  type LinkReferences,
  type VerificationBundleData,
  type WatchPathsResult,
} from "../../shared/index.ts";
import { execCommand } from "../../shared/utils/exec.js";
import { execFailureMessage } from "../../shared/utils/format-error.js";
import { runPluginCLI } from "../../shared/plugin-runner.js";
import {
  traverseDirectory,
  jsonArtifactFilter,
  fileExists,
  readJsonFile,
} from "../../shared/utils/artifacts.js";

// PLUGIN_VERSION is injected at build time via --define:PLUGIN_VERSION
declare const PLUGIN_VERSION: string;

// Foundry artifact structure
interface FoundryArtifact {
  abi: any[];
  bytecode: {
    object: string;
    opcodes?: string;
    sourceMap?: string;
    linkReferences?: any;
  };
  deployedBytecode?: {
    object: string;
    opcodes?: string;
    sourceMap?: string;
    linkReferences?: any;
  };
  methodIdentifiers?: Record<string, string>;
  rawMetadata?: string;
  metadata?: {
    compiler?: {
      version: string;
    };
    language?: string;
    output?: {
      abi?: any[];
      devdoc?: any;
      userdoc?: any;
    };
    settings?: {
      optimizer?: SolcOptimizerSettings;
      evmVersion?: string;
      viaIR?: boolean;
      metadata?: {
        bytecodeHash?: string;
      };
      compilationTarget?: Record<string, string>;
    };
    sources?: Record<
      string,
      {
        keccak256?: string;
        license?: string;
        urls?: string[];
      }
    >;
    version?: number;
  };
  storageLayout?: {
    storage: any[];
    types: Record<string, any>;
  };
  userdoc?: any;
  devdoc?: any;
  ir?: string;
  irOptimized?: string;
  ewasm?: any;
}

export function foundryContractIdentifier(
  artifact: FoundryArtifact,
): string | null {
  const targets = artifact.metadata?.settings?.compilationTarget;
  const [sourcePath, contractName] = Object.entries(targets ?? {})[0] ?? [];
  if (!sourcePath || !contractName) return null;
  return `${sourcePath}:${contractName}`;
}

interface FoundryFilesCache {
  files?: Record<string, { artifacts?: Record<string, Record<string, Record<string, { path?: string }>>> }>;
}

// Foundry names an artifact Contract.json even when compilation_restrictions
// route its only build through a non-default profile, so the filename alone
// cannot name the profile. The files cache records it per artifact path.
export function foundryCacheProfile(
  cache: FoundryFilesCache | null | undefined,
  artifactPath: string,
  sourcePath: string,
  contractName: string,
): string | undefined {
  const byVersion = cache?.files?.[sourcePath]?.artifacts?.[contractName] ?? {};
  for (const byProfile of Object.values(byVersion)) {
    for (const [profile, entry] of Object.entries(byProfile ?? {})) {
      if (entry?.path && (artifactPath === entry.path || artifactPath.endsWith(`/${entry.path}`))) return profile;
    }
  }
  return undefined;
}

// Repos with additional_compiler_profiles compile one source under several
// settings. Naming the artifact's own profile and compiler keeps forge on the
// settings that produced these bytes; standardJsonSettingsMismatches is the
// guard that refuses a bundle if it still picks different ones.
export function foundryVerifyArgs(
  artifactPath: string,
  artifact: FoundryArtifact,
  cache?: FoundryFilesCache | null,
): string[] | null {
  const contractIdentifier = foundryContractIdentifier(artifact);
  const solcVersion = artifact.metadata?.compiler?.version;
  if (!contractIdentifier || !solcVersion) return null;
  const [sourcePath, contractName] = contractIdentifier.split(/:(?=[^:]+$)/);
  const profile =
    foundryCacheProfile(cache, artifactPath, sourcePath, contractName) ??
    parseFoundryArtifactVariant(artifactPath, sourcePath, contractName)?.profile;
  return [
    "verify-contract",
    "0x0000000000000000000000000000000000000000",
    contractIdentifier,
    "--show-standard-json-input",
    "--compiler-version",
    withVersionPrefix(solcVersion),
    ...(profile ? ["--compilation-profile", profile] : []),
  ];
}

type SolcOptimizerSettings = {
  enabled?: boolean;
  runs?: number;
  details?: Record<string, unknown> & { yulDetails?: Record<string, unknown> };
};

// solc's two optimizer presets, selected by `enabled` and then overridden by
// any `details`. The metadata records `enabled` only when the resulting
// components equal one of these presets; otherwise it records the fully
// expanded `details` and no `enabled` (for example optimizer_details =
// { yul = false } with the optimizer on). The presets depend on the compiler:
// the Yul optimizer joined the enabled preset in 0.6.0, and the metadata
// lists inliner from 0.8.2 and simpleCounterForLoopUncheckedIncrement from
// 0.8.22 (solc's OptimiserSettings.h and CompilerStack.cpp at those tags).
function solcOptimizerPreset(enabled: boolean, version: SolcVersion | undefined): Record<string, boolean> {
  const atLeast = (minor: number, patch: number) =>
    version === undefined || version[0] > minor || (version[0] === minor && version[1] >= patch);
  const preset: Record<string, boolean> = {
    peephole: true,
    jumpdestRemover: true,
    orderLiterals: enabled,
    deduplicate: enabled,
    cse: enabled,
    constantOptimizer: enabled,
    yul: enabled && atLeast(6, 0),
  };
  if (atLeast(8, 2)) preset.inliner = enabled;
  if (atLeast(8, 22)) preset.simpleCounterForLoopUncheckedIncrement = true;
  return preset;
}

// [minor, patch] of a 0.x solc version such as "0.8.26+commit.8a97fa7a".
type SolcVersion = [number, number];
function parseSolcVersion(version: string | undefined): SolcVersion | undefined {
  const match = version?.match(/^v?0\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

// From 0.8.18 the metadata records optimizerSteps as "<steps>:<cleanup>",
// filling in the version's default cleanup sequence when the configured one
// has no ':' (so "u" becomes "u:fDnTOcmuO" on 0.8.26). Earlier compilers
// record the string as given. Defaults from solc's OptimiserSettings.h:
// fDnTOc in 0.8.18, fDnTOcmu in 0.8.22, fDnTOcmuO in 0.8.26 (unchanged
// through 0.8.38). A later default change makes the guard refuse, not pass.
function metadataOptimizerSteps(steps: string, version: SolcVersion | undefined): string {
  if (steps.includes(":") || version === undefined || version[0] !== 8 || version[1] < 18) return steps;
  const cleanup = version[1] >= 26 ? "fDnTOcmuO" : version[1] >= 22 ? "fDnTOcmu" : "fDnTOc";
  return `${steps}:${cleanup}`;
}

// Compares the optimizer components the bytecode was built with, not the raw
// keys: the artifact metadata and forge's standard JSON spell the same
// configuration differently.
function optimizerSettingsMismatches(
  expected: SolcOptimizerSettings | undefined,
  actual: SolcOptimizerSettings | undefined,
  compilerVersion: string | undefined,
): Array<[string, unknown, unknown]> {
  const version = parseSolcVersion(compilerVersion);
  const actualEnabled = actual?.enabled ?? false;
  const actualDetails = actual?.details ?? {};
  const pairs: Array<[string, unknown, unknown]> = [];
  const expectedDetails = expected?.details;
  if (expectedDetails === undefined) {
    const expectedEnabled = expected?.enabled ?? false;
    pairs.push(["optimizer.enabled", expectedEnabled, actualEnabled]);
    if (expectedEnabled === actualEnabled) {
      // Details in the standard JSON must leave the components on the preset
      // the artifact records.
      const preset = solcOptimizerPreset(expectedEnabled, version);
      for (const [key, got] of Object.entries(actualDetails)) {
        if (typeof got === "boolean" && key in preset) pairs.push([`optimizer.details.${key}`, preset[key], got]);
      }
    }
  } else {
    // Components the standard JSON leaves unset come from the preset its
    // `enabled` selects.
    const preset = solcOptimizerPreset(actualEnabled, version);
    for (const [key, want] of Object.entries(expectedDetails)) {
      if (typeof want !== "boolean") continue;
      const got = actualDetails[key] ?? preset[key];
      if (got !== undefined) pairs.push([`optimizer.details.${key}`, want, got]);
    }
    // solc leaves yulDetails out of the metadata in some configurations, so
    // only keys both sides set are comparable.
    for (const [key, raw] of Object.entries(actualDetails.yulDetails ?? {})) {
      const want = expectedDetails.yulDetails?.[key];
      const got = key === "optimizerSteps" && typeof raw === "string" ? metadataOptimizerSteps(raw, version) : raw;
      if (want !== undefined) pairs.push([`optimizer.details.yulDetails.${key}`, want, got]);
    }
  }
  // runs only shapes the bytecode when some optimizer stage beyond the
  // minimal preset is on.
  const runsMatter = expectedDetails !== undefined || expected?.enabled === true;
  pairs.push(["optimizer.runs", runsMatter ? expected?.runs : undefined, runsMatter ? actual?.runs : undefined]);
  return pairs;
}

// A bundle built from the wrong settings fails explorer verification with a
// bytecode mismatch long after the deploy. Refuse one whose optimizer, viaIR,
// evmVersion or metadata bytecodeHash differ from the artifact's metadata.
export function standardJsonSettingsMismatches(
  artifact: FoundryArtifact,
  standardJsonInput: unknown,
): string[] {
  const expected = artifact.metadata?.settings;
  const actual = (standardJsonInput as { settings?: { optimizer?: SolcOptimizerSettings; evmVersion?: string; viaIR?: boolean; metadata?: { bytecodeHash?: string } } } | null)?.settings;
  if (!expected) return [];
  const pairs: Array<[string, unknown, unknown]> = [
    ...optimizerSettingsMismatches(expected.optimizer, actual?.optimizer, artifact.metadata?.compiler?.version),
    ["viaIR", expected.viaIR ?? false, actual?.viaIR ?? false],
    ["evmVersion", expected.evmVersion, expected.evmVersion === undefined ? undefined : actual?.evmVersion],
    // solc defaults bytecodeHash to ipfs when the setting is absent.
    ["metadata.bytecodeHash", expected.metadata?.bytecodeHash ?? "ipfs", actual?.metadata?.bytecodeHash ?? "ipfs"],
  ];
  return pairs
    .filter(([, want, got]) => want !== got)
    .map(([field, want, got]) => `${field}: artifact ${String(want)}, standard JSON ${String(got)}`);
}

// foundry.toml may interpolate ${VAR} in [etherscan] or [rpc_endpoints] (for
// example deploy-time API keys). Forge resolves the whole config before
// printing standard JSON input and aborts on any unset variable, although
// the bundle never uses those values. Fill each missing one with a
// placeholder and retry, bounded so a misparse cannot loop.
const MAX_CONFIG_ENV_PLACEHOLDERS = 16;
export const CONFIG_ENV_PLACEHOLDER = "ignite-unset-config-placeholder";
export function missingConfigEnvVar(stderr: string): string | undefined {
  return stderr.match(/environment variable `([A-Za-z_][A-Za-z0-9_]*)` not found/)?.[1];
}

export function standardJsonUsesPlaceholder(standardJsonInput: unknown, placeholders: string[]): boolean {
  return placeholders.length > 0 && JSON.stringify(standardJsonInput).includes(CONFIG_ENV_PLACEHOLDER);
}

// The first "Error:" line forge prints, without ANSI colors, capped for display.
export function forgeErrorLine(stderr: string): string | undefined {
  const line = stderr
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith("Error:"));
  return line ? line.slice(0, 300) : undefined;
}

type ExecForge = (args: string[], env: Record<string, string>) => ReturnType<typeof execCommand>;
const execForge: ExecForge = (args, env) => execCommand("forge", args, "/workspace", { env });

export async function runWithConfigEnvPlaceholders(
  args: string[],
  exec: ExecForge = execForge,
): Promise<{ result: Awaited<ReturnType<typeof execCommand>>; placeholders: string[] }> {
  const env: Record<string, string> = {};
  for (let attempt = 0; ; attempt += 1) {
    const result = await exec(args, env);
    const placeholders = Object.keys(env);
    if (result.success || attempt >= MAX_CONFIG_ENV_PLACEHOLDERS) return { result, placeholders };
    const missing = missingConfigEnvVar(String(result.error?.details?.stderr ?? ""));
    if (!missing || missing in env) return { result, placeholders };
    console.warn(`foundry.toml references unset ${missing}; using a placeholder to print standard JSON input`);
    env[missing] = CONFIG_ENV_PLACEHOLDER;
  }
}

export function parseFoundryStandardJsonInput(stdout: string): unknown | null {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

export function withVersionPrefix(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

/**
 * Foundry writes profile variants alongside the primary artifact in the
 * source's `.sol` directory. Metadata describes the compilation, but is not
 * an identity-safe source for the profile suffix, so this deliberately reads
 * only that filename.
 */
export function parseFoundryArtifactVariant(
  artifactPath: string,
  sourcePath: string,
  contractName: string,
): ArtifactLocation["variant"] | undefined {
  if (basename(dirname(artifactPath)) !== basename(sourcePath)) {
    return undefined;
  }

  const fileStem = basename(artifactPath, ".json");
  if (fileStem !== contractName && !fileStem.startsWith(`${contractName}.`)) {
    return undefined;
  }

  const suffix = fileStem.slice(contractName.length + 1);
  if (!suffix) return undefined;

  if (/^\d+\.\d+\.\d+$/.test(suffix)) {
    return { solcVersion: suffix };
  }
  const versionAndProfile = suffix.match(/^(\d+\.\d+\.\d+)\.(.+)$/);
  if (versionAndProfile) {
    return { solcVersion: versionAndProfile[1], profile: versionAndProfile[2] };
  }

  return { profile: suffix };
}

export class FoundryPlugin extends CompilerPlugin {
  // Static metadata for registry generation (no instantiation needed)
  protected static getMetadata(): PluginMetadata {
    return {
      id: "foundry",
      types: [PluginType.COMPILER],
      name: "Foundry",
      version: PLUGIN_VERSION,
      baseImage: "ignite/compiler_foundry:latest",
    };
  }

  async detect(): Promise<PluginResponse<DetectionResult>> {
    try {
      const foundryTomlPath = join("/workspace", "foundry.toml");
      await fs.access(foundryTomlPath);

      return {
        success: true,
        data: {
          detected: true,
        },
      };
    } catch {
      return {
        success: true,
        data: {
          detected: false,
        },
      };
    }
  }

  async install(): Promise<PluginResponse<NoResult>> {
    // First, update git submodules
    const submoduleResult = await execCommand(
      "git",
      ["submodule", "update", "--init", "--recursive"],
      "/workspace",
    );

    if (!submoduleResult.success) {
      return {
        success: false,
        error: {
          code: "GIT_SUBMODULE_FAILED",
          message: execFailureMessage(
            "Failed to update git submodules",
            submoduleResult,
          ),
          details: submoduleResult.error?.details,
        },
      };
    }

    // Then run forge install
    const forgeResult = await execCommand("forge", ["install"], "/workspace");

    if (!forgeResult.success) {
      return {
        success: false,
        error: {
          code: "FORGE_INSTALL_FAILED",
          message: execFailureMessage("forge install failed", forgeResult),
          details: forgeResult.error?.details,
        },
      };
    }

    return {
      success: true,
      data: {},
    };
  }

  async compile(): Promise<PluginResponse<NoResult>> {
    const result = await execCommand("forge", ["build"], "/workspace");

    if (!result.success) {
      return {
        success: false,
        error: {
          code: "FORGE_BUILD_FAILED",
          message: execFailureMessage("Compilation failed", result),
          details: result.error?.details,
        },
      };
    }

    return {
      success: true,
      data: {},
    };
  }

  async listArtifacts(): Promise<PluginResponse<ArtifactListResult>> {
    try {
      const workspaceRoot = "/workspace";

      // Parse foundry.toml to get the out directory (default: "out")
      const outDir = await this.getFoundryDir(workspaceRoot, "out");
      const artifactsPath = join(workspaceRoot, outDir);

      // Check if artifacts directory exists
      if (!(await fileExists(artifactsPath))) {
        return {
          success: true,
          data: {
            artifacts: [],
          },
        };
      }

      // Traverse artifacts directory for JSON files
      const artifactFiles = await traverseDirectory(
        artifactsPath,
        jsonArtifactFilter,
        workspaceRoot,
      );

      const artifacts: ArtifactLocation[] = [];

      // Process each artifact file and read contents to check bytecode
      for (const file of artifactFiles) {
        // Validate and sanitize paths to prevent JSON corruption
        if (!file.relativePath) {
          continue; // Skip invalid entries
        }

        // Read and parse the artifact file
        const artifactData = await readJsonFile<FoundryArtifact>(file.path);
        if (!artifactData) {
          continue; // Skip if can't read or parse JSON
        }

        // Skip if bytecode is empty (0x means no deployable bytecode)
        if (
          !artifactData.bytecode?.object ||
          artifactData.bytecode.object === "0x"
        ) {
          continue;
        }

        // Extract source path from artifact metadata using compilationTarget
        const compilationTarget =
          artifactData.metadata?.settings?.compilationTarget;
        const targets = Object.entries(compilationTarget ?? {});
        if (targets.length > 1) {
          console.warn(
            `Skipping Foundry artifact ${file.relativePath}: compilationTarget has multiple entries`,
          );
          continue;
        }

        for (const [sourcePath, contractName] of targets) {

          // Validate final paths
          if (!contractName || !sourcePath || !file.relativePath) {
            continue; // Skip invalid entries
          }

          if (
            sourcePath.startsWith("test") ||
            sourcePath.startsWith("script") ||
            sourcePath.includes("forge-std")
          ) {
            continue;
          }

          const variant = parseFoundryArtifactVariant(
            file.relativePath,
            sourcePath,
            contractName,
          );
          const artifact: ArtifactLocation = {
            contractName: contractName.trim(),
            sourcePath: sourcePath.trim(),
            artifactPath: file.relativePath.trim(),
            ...(variant && { variant }),
          };

          artifacts.push(artifact);
        }
      }

      return {
        success: true,
        data: {
          artifacts,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: {
          code: "ARTIFACT_LISTING_FAILED",
          message: `Failed to list artifacts: ${
            error instanceof Error ? error.message : String(error)
          }`,
          details: {
            stack: error instanceof Error ? error.stack : undefined,
          },
        },
      };
    }
  }

  async getArtifactData(
    options: GetArtifactDataOptions,
  ): Promise<PluginResponse<ArtifactData>> {
    try {
      const workspaceRoot = "/workspace";
      const artifactPath = join(workspaceRoot, options.artifactPath);

      // Check if artifact file exists
      if (!(await fileExists(artifactPath))) {
        return {
          success: false,
          error: {
            code: "ARTIFACT_NOT_FOUND",
            message: `Artifact file not found: ${options.artifactPath}`,
          },
        };
      }

      // Read and parse the artifact file
      const artifactData = await readJsonFile<FoundryArtifact>(artifactPath);
      if (!artifactData) {
        return {
          success: false,
          error: {
            code: "ARTIFACT_PARSE_ERROR",
            message: `Failed to parse artifact file: ${options.artifactPath}`,
          },
        };
      }

      // Extract compilation settings from metadata
      const metadata = artifactData.metadata;
      const settings = metadata?.settings;
      const compiler = metadata?.compiler;

      // Parse link references for both creation and deployed bytecode
      const creationCodeLinkReferences = this.parseLinkReferences(
        artifactData.bytecode?.linkReferences,
      );
      const deployedBytecodeLinkReferences = this.parseLinkReferences(
        artifactData.deployedBytecode?.linkReferences,
      );

      const result: ArtifactData = {
        solidityVersion: compiler?.version || "unknown",
        optimizer: settings?.optimizer?.enabled || false,
        optimizerRuns: settings?.optimizer?.runs || 0,
        evmVersion: settings?.evmVersion,
        viaIR: settings?.viaIR || false,
        bytecodeHash: settings?.metadata?.bytecodeHash || "ipfs",
        abi: artifactData.abi || [],
        creationCode: artifactData.bytecode?.object || "0x",
        deployedBytecode: artifactData.deployedBytecode?.object || "0x",
        ...(creationCodeLinkReferences && {
          creationCodeLinkReferences,
        }),
        ...(deployedBytecodeLinkReferences && {
          deployedBytecodeLinkReferences,
        }),
      };

      return {
        success: true,
        data: result,
      };
    } catch (error) {
      return {
        success: false,
        error: {
          code: "ARTIFACT_DATA_EXTRACTION_FAILED",
          message: `Failed to extract artifact data: ${
            error instanceof Error ? error.message : String(error)
          }`,
          details: {
            stack: error instanceof Error ? error.stack : undefined,
          },
        },
      };
    }
  }

  async getVerificationBundle(
    options: GetVerificationBundleOptions,
  ): Promise<PluginResponse<VerificationBundleData>> {
    try {
      const artifactPath = join("/workspace", options.artifactPath);
      const artifact = await readJsonFile<FoundryArtifact>(artifactPath);
      if (!artifact) return bundleUnavailable(`Failed to parse artifact: ${options.artifactPath}`);

      const contractIdentifier = foundryContractIdentifier(artifact);
      const solcVersion = artifact.metadata?.compiler?.version;
      const creationCode = artifact.bytecode?.object;
      const cacheDir = await this.getFoundryDir("/workspace", "cache_path", "cache");
      const cache = await readJsonFile<FoundryFilesCache>(foundryFilesCachePath("/workspace", cacheDir));
      const verifyArgs = foundryVerifyArgs(options.artifactPath, artifact, cache);
      if (!contractIdentifier || !solcVersion || !creationCode || !verifyArgs) {
        return bundleUnavailable(
          `Artifact does not contain verification bundle metadata: ${options.artifactPath}`,
        );
      }

      const { result: command, placeholders } = await runWithConfigEnvPlaceholders(verifyArgs);
      if (!command.success) {
        const forgeError = forgeErrorLine(String(command.error?.details?.stderr ?? ""));
        return bundleUnavailable(
          `Failed to obtain standard JSON input for ${contractIdentifier}${forgeError ? ` (${forgeError})` : ""}${placeholders.length ? `; placeholders for ${placeholders.join(", ")}` : ""}`,
          { ...command.error?.details, ...(placeholders.length ? { placeholders } : {}) },
        );
      }

      const standardJsonInput = parseFoundryStandardJsonInput(command.data.stdout);
      if (!standardJsonInput) {
        return bundleUnavailable(
          `Forge returned invalid standard JSON input for ${contractIdentifier}`,
        );
      }
      // A placeholder may only stand in for config the bundle never reads.
      if (standardJsonUsesPlaceholder(standardJsonInput, placeholders)) {
        return bundleUnavailable(
          `Standard JSON input for ${contractIdentifier} depends on unset environment variables`,
          { placeholders },
        );
      }
      const mismatches = standardJsonSettingsMismatches(artifact, standardJsonInput);
      if (mismatches.length > 0) {
        return bundleUnavailable(
          `Standard JSON input for ${contractIdentifier} does not match the artifact's compiler settings`,
          { artifactPath: options.artifactPath, mismatches },
        );
      }

      return {
        success: true,
        data: {
          standardJsonInput,
          solcVersion: withVersionPrefix(solcVersion),
          contractIdentifier,
          creationCode,
        },
      };
    } catch (error) {
      return bundleUnavailable(
        `Failed to obtain verification bundle: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // Helper method to parse Foundry link references into our standard format
  private parseLinkReferences(linkRefs: any): LinkReferences | undefined {
    if (!linkRefs || typeof linkRefs !== "object") {
      return undefined;
    }

    const result: LinkReferences = {};

    // Foundry link references structure: { "path/file.sol": { "ContractName": [{ start: number, length: number }] } }
    for (const [filePath, contracts] of Object.entries(linkRefs)) {
      if (typeof contracts === "object" && contracts !== null) {
        result[filePath] = {};
        for (const [contractName, positions] of Object.entries(contracts)) {
          if (Array.isArray(positions)) {
            result[filePath][contractName] = positions.map((pos: any) => ({
              start: pos.start || 0,
              length: pos.length || 0,
            }));
          }
        }
      }
    }

    return Object.keys(result).length > 0 ? result : undefined;
  }

  // Parse foundry.toml to resolve a profile setting, honoring FOUNDRY_PROFILE
  // with fallback to the default profile. Returns undefined when the file or
  // key is absent or unparseable.
  private async getFoundryValue(
    workspaceRoot: string,
    key: string,
  ): Promise<unknown> {
    const foundryTomlPath = join(workspaceRoot, "foundry.toml");

    try {
      if (!(await fileExists(foundryTomlPath))) {
        return undefined;
      }

      const tomlContent = await fs.readFile(foundryTomlPath, "utf-8");
      const config = parseToml(tomlContent) as {
        profile?: Record<string, Record<string, unknown>>;
      };

      const profileName = process.env.FOUNDRY_PROFILE || "default";
      return (
        config.profile?.[profileName]?.[key] ?? config.profile?.default?.[key]
      );
    } catch {
      return undefined;
    }
  }

  // Parse foundry.toml to resolve a directory setting (e.g. "out", "src")
  private async getFoundryDir(
    workspaceRoot: string,
    dir: string,
    defaultDir: string = dir,
  ): Promise<string> {
    const value = await this.getFoundryValue(workspaceRoot, dir);
    return typeof value === "string" ? value : defaultDir;
  }

  async getWatchPaths(): Promise<PluginResponse<WatchPathsResult>> {
    try {
      const ws = "/workspace";
      const src = await this.getFoundryDir(ws, "src");
      const out = await this.getFoundryDir(ws, "out");
      const test = await this.getFoundryDir(ws, "test");
      const script = await this.getFoundryDir(ws, "script");
      const libsValue = await this.getFoundryValue(ws, "libs");
      const libs =
        Array.isArray(libsValue) &&
        libsValue.every((l) => typeof l === "string") &&
        libsValue.length > 0
          ? (libsValue as string[])
          : ["lib"];

      return {
        success: true,
        data: {
          config: ["foundry.toml", "remappings.txt"],
          sources: [src, test, script, ...libs],
          artifacts: [out],
        },
      };
    } catch (error) {
      return {
        success: false,
        error: {
          code: "WATCH_PATHS_ERROR",
          message: `Failed to resolve watch paths: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
  }
}

// The files cache lives under foundry.toml's cache_path, not always under cache/.
export function foundryFilesCachePath(workspaceRoot: string, cacheDir: string): string {
  return join(workspaceRoot, cacheDir, "solidity-files-cache.json");
}

function bundleUnavailable(
  message: string,
  details?: Record<string, unknown>,
): PluginResponse<never> {
  return {
    success: false,
    error: { code: "BUNDLE_UNAVAILABLE", message, details },
  };
}

const plugin = new FoundryPlugin();

// Export plugin instance as default for registry generation
export default plugin;

// CLI entrypoint - type-safe generic plugin execution
runPluginCLI<CompilerOperation>(plugin);
