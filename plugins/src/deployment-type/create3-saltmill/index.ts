// Mines CreateX CREATE3 salts with saltmill (CPU-only inside the container).
// It is a salt source for the core `create3` strategy: core calls
// prepareDeployment through its mining job and re-derives the returned
// address before trusting it.
import { spawn } from "node:child_process";
import {
  DeploymentTypePlugin,
  PluginType,
  runPluginCLI,
  type DeploymentTypeOperations,
  type DescribeDeploymentTypeResult,
  type PluginMetadata,
  type PluginResponse,
  type PrepareDeploymentParams,
  type PrepareDeploymentResult,
  type ValidateDeploymentParams,
  type ValidateDeploymentResult,
} from "../../shared/index.ts";

declare const PLUGIN_VERSION: string;

const CREATEX_ADDRESS = "0xba5ed099633d3b313e4d5f7bdc1305d3c28ba5ed";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PREFIX = /^[0-9a-fA-F]{1,40}$/;
const HIT = /^(0x[0-9a-fA-F]{64}) (0x[0-9a-fA-F]{40})$/;
// Core's plugin exec timeout is 15 minutes; stop saltmill first so the run
// ends with a readable error instead of a killed container.
const DEFAULT_TIME_LIMIT_SECONDS = 14 * 60;
const MAX_BENCHMARK_SECONDS = 30;

export type Protection = "sender" | "sender-chain" | "open" | "open-chain";
export interface MineRequest {
  protection: Protection;
  prefix: string;
  caller?: string;
  chainId: number;
  timeLimitSeconds: number;
}

function fail<T>(code: string, message: string): PluginResponse<T> {
  return { success: false, error: { code, message } };
}

export function parseMineRequest(
  options: PrepareDeploymentParams,
): MineRequest {
  const params = options.params ?? {};
  const protection = params.protection ?? "sender";
  if (
    !["sender", "sender-chain", "open", "open-chain"].includes(
      protection as string,
    )
  )
    throw new Error(
      "protection must be sender, sender-chain, open or open-chain",
    );
  const prefix =
    typeof params.prefix === "string" ? params.prefix.replace(/^0x/i, "") : "";
  if (!PREFIX.test(prefix))
    throw new Error("prefix must be 1 to 40 hexadecimal characters");
  const caller = typeof params.caller === "string" ? params.caller : undefined;
  if (
    (protection === "sender" || protection === "sender-chain") &&
    (!caller || !ADDRESS.test(caller))
  )
    throw new Error(
      "caller must be the deploying signer address for a sender-protected salt",
    );
  const timeLimit = params.timeLimitSeconds;
  if (
    timeLimit !== undefined &&
    (typeof timeLimit !== "number" ||
      !Number.isInteger(timeLimit) ||
      timeLimit < 1 ||
      timeLimit > DEFAULT_TIME_LIMIT_SECONDS)
  )
    throw new Error(
      `timeLimitSeconds must be an integer from 1 to ${DEFAULT_TIME_LIMIT_SECONDS}`,
    );
  return {
    protection: protection as Protection,
    prefix: prefix.toLowerCase(),
    ...(caller ? { caller } : {}),
    chainId: options.chainId,
    timeLimitSeconds:
      (timeLimit as number | undefined) ?? DEFAULT_TIME_LIMIT_SECONDS,
  };
}

/** The saltmill argv for a request; the same flags a user runs natively. */
export function saltmillArgs(request: MineRequest): string[] {
  const args = [
    "--scheme",
    "create3",
    "--compute",
    "cpu",
    "--prefix",
    request.prefix,
    "--time-limit",
    String(request.timeLimitSeconds),
  ];
  if (request.protection === "sender" || request.protection === "sender-chain")
    args.push("--caller", request.caller!);
  else args.push("--guard", "createx-open");
  if (
    request.protection === "sender-chain" ||
    request.protection === "open-chain"
  )
    args.push("--chain-id", String(request.chainId));
  return args;
}

/** Parses saltmill's `<salt> <checksummed address>` hit line from stdout. */
export function parseHit(
  stdout: string,
): { salt: string; predictedAddress: string } | undefined {
  for (const line of stdout.split("\n")) {
    const match = HIT.exec(line.trim());
    if (match)
      return { salt: match[1]!.toLowerCase(), predictedAddress: match[2]! };
  }
  return undefined;
}

/** Saltmill's `--bench --json` result: salts per second for CREATE3 on the CPU. */
export function parseBenchmark(stdout: string): number | undefined {
  try {
    const parsed = JSON.parse(stdout.trim()) as {
      results?: Array<{
        scheme?: string;
        compute?: string;
        salts_per_second?: number | null;
      }>;
    };
    const rate = parsed.results?.find(
      (entry) => entry.scheme === "create3" && entry.compute === "cpu",
    )?.salts_per_second;
    return typeof rate === "number" && rate > 0 ? rate : undefined;
  } catch {
    return undefined;
  }
}

function saltmillBin(): string {
  return process.env.SALTMILL_BIN || "saltmill";
}

export function runSaltmill(
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(saltmillBin(), args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;
      // Progress lines ("12s: 1.20 billion salts tried, 45.0 M/s, 0 found")
      // reach the core job log through the plugin's stderr.
      process.stderr.write(text);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1)?.slice(0, 240) ?? "";
}

export class Create3SaltmillPlugin extends DeploymentTypePlugin {
  protected static getMetadata(): PluginMetadata {
    return {
      id: "create3-saltmill",
      types: [PluginType.DEPLOYMENT_TYPE],
      name: "CREATE3 salt miner (saltmill)",
      version: typeof PLUGIN_VERSION === "string" ? PLUGIN_VERSION : "0.1.0",
      baseImage: "ignite/deployment-type_create3-saltmill:latest",
      permissions: [],
      operations: [
        "describeDeploymentType",
        "prepareDeployment",
        "validateDeployment",
      ],
      configFields: [],
    };
  }

  async describeDeploymentType(): Promise<
    PluginResponse<DescribeDeploymentTypeResult>
  > {
    return {
      success: true,
      data: {
        label: "CREATE3 salt miner",
        description:
          "Mines CreateX deployCreate3 salts whose address starts with a chosen hex prefix. Used by the Create3 strategy.",
        params: [
          {
            key: "prefix",
            label: "Address prefix",
            type: "string",
            required: true,
            description: "Hex characters the address must start with.",
          },
          {
            key: "protection",
            label: "Salt protection",
            type: "select",
            required: false,
            options: [
              {
                value: "sender",
                label: "Signer only, same address on every chain",
              },
              { value: "sender-chain", label: "Signer only, this chain only" },
              { value: "open", label: "Anyone, same address on every chain" },
              { value: "open-chain", label: "Anyone, this chain only" },
            ],
          },
          {
            key: "caller",
            label: "Signer address",
            type: "string",
            required: false,
            description: "Required for signer-only salts.",
          },
          {
            key: "timeLimitSeconds",
            label: "Time limit (seconds)",
            type: "number",
            required: false,
          },
          {
            key: "benchmarkSeconds",
            label: "Benchmark (seconds)",
            type: "number",
            required: false,
            description: "Measure the hash rate instead of mining.",
          },
        ],
      },
    };
  }

  async prepareDeployment(
    options: PrepareDeploymentParams,
  ): Promise<PluginResponse<PrepareDeploymentResult>> {
    if (options.proxyAddress.toLowerCase() !== CREATEX_ADDRESS)
      return fail(
        "CREATE3_ONLY",
        "This plugin mines CreateX CREATE3 salts; choose the Create3 strategy instead of using it as a deployment type",
      );
    const benchmark = options.params?.benchmarkSeconds;
    if (benchmark !== undefined) return this.benchmark(benchmark);
    let request: MineRequest;
    try {
      request = parseMineRequest(options);
    } catch (error) {
      return fail(
        "INVALID_PARAMS",
        error instanceof Error ? error.message : String(error),
      );
    }
    let result: Awaited<ReturnType<typeof runSaltmill>>;
    try {
      result = await runSaltmill(saltmillArgs(request));
    } catch (error) {
      return fail(
        "SALTMILL_UNAVAILABLE",
        `saltmill could not start: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const hit = parseHit(result.stdout);
    if (!hit)
      return fail(
        result.code === 0 ? "SALTMILL_NO_HIT" : "SALTMILL_FAILED",
        lastLine(result.stderr) || `saltmill exited with code ${result.code}`,
      );
    return {
      success: true,
      data: { ...hit, notes: [lastLine(result.stderr)].filter(Boolean) },
    };
  }

  async validateDeployment(
    options: ValidateDeploymentParams,
  ): Promise<PluginResponse<ValidateDeploymentResult>> {
    const prefix =
      typeof options.params?.prefix === "string"
        ? options.params.prefix.replace(/^0x/i, "").toLowerCase()
        : "";
    const ok = options.predictedAddress
      .slice(2)
      .toLowerCase()
      .startsWith(prefix);
    return {
      success: true,
      data: ok
        ? { ok }
        : { ok, reason: `predicted address does not start with 0x${prefix}` },
    };
  }

  private async benchmark(
    seconds: unknown,
  ): Promise<PluginResponse<PrepareDeploymentResult>> {
    if (
      typeof seconds !== "number" ||
      !Number.isInteger(seconds) ||
      seconds < 1 ||
      seconds > MAX_BENCHMARK_SECONDS
    )
      return fail(
        "INVALID_PARAMS",
        `benchmarkSeconds must be an integer from 1 to ${MAX_BENCHMARK_SECONDS}`,
      );
    let result: Awaited<ReturnType<typeof runSaltmill>>;
    try {
      result = await runSaltmill([
        "--bench",
        String(seconds),
        "--scheme",
        "create3",
        "--compute",
        "cpu",
        "--json",
      ]);
    } catch (error) {
      return fail(
        "SALTMILL_UNAVAILABLE",
        `saltmill could not start: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const rate = parseBenchmark(result.stdout);
    if (rate === undefined)
      return fail(
        "SALTMILL_FAILED",
        lastLine(result.stderr) ||
          "saltmill benchmark returned no CREATE3 CPU rate",
      );
    // The deployment-type result has no rate field; the rate travels as a note
    // and the salt/address are placeholders core ignores for benchmarks.
    return {
      success: true,
      data: {
        salt: `0x${"0".repeat(64)}`,
        predictedAddress: `0x${"0".repeat(40)}`,
        notes: [`salts_per_second=${Math.round(rate)}`],
      },
    };
  }
}

const plugin = new Create3SaltmillPlugin();
export default plugin;

runPluginCLI<keyof DeploymentTypeOperations>(plugin);
