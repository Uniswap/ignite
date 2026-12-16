import type { FastifyReply, FastifyRequest } from 'fastify';
import type { BenchmarkCreate3SaltData, IApiError, IApiResponse, JobStartedData, ListDeploymentTypesData, MineCreate3SaltRequest } from '@ignite/api';
import { DeploymentTypeService } from '../deployments/DeploymentTypeService.js';
import { benchmarkCreate3Salt, mineCreate3Salt, type ExecutePlugin } from '../deployments/create3Mining.js';
import { JobManager } from '../jobs/JobManager.js';
import { PluginExecutor } from '../plugins/containers/PluginExecutor.js';
import { sendCaughtError } from './utils/errors.js';
import { IgniteError } from '../types/errors.js';

export interface DeploymentTypeHandlerDeps {
  jobs: Pick<JobManager, 'start' | 'list'>;
  execute: ExecutePlugin;
}

const MINE_JOB_TYPE = 'create3.mine';

export function createDeploymentTypeHandlers(deps?: Partial<DeploymentTypeHandlerDeps>) {
  const jobs = () => deps?.jobs ?? JobManager.getInstance();
  const execute: ExecutePlugin = deps?.execute ?? ((id, operation, options, opts) => PluginExecutor.getInstance().execute(id, operation, options, opts));
  // The miner saturates every core, so one benchmark serves the whole process
  // and concurrent callers share the one in flight. A failed run is dropped
  // so the next request retries.
  let benchmark: Promise<number> | undefined;
  const measuredRate = () => {
    // A rate measured while a mining job holds the cores would be cached low.
    if (!benchmark && jobs().list({ active: true }).some((job) => job.type === MINE_JOB_TYPE))
      throw new IgniteError('A salt is being mined; the rate can be measured once it finishes', 'CREATE3_MINE_BUSY');
    benchmark ??= benchmarkCreate3Salt(execute).catch((error: unknown) => { benchmark = undefined; throw error; });
    return benchmark;
  };
  return {
    listDeploymentTypes: async (_request: FastifyRequest, reply: FastifyReply): Promise<IApiResponse<ListDeploymentTypesData>> => {
      try { return reply.status(200).send({ data: { deploymentTypes: await DeploymentTypeService.getInstance().list() } }); }
      catch (error) { return sendCaughtError(reply, error, 'DEPLOYMENT_TYPE_OP_FAILED' as never, 'Failed to list deployment types'); }
    },
    mineCreate3Salt: async (request: FastifyRequest<{ Body: MineCreate3SaltRequest }>, reply: FastifyReply): Promise<IApiResponse<JobStartedData>> => {
      try {
        const body = request.body;
        // Each mining job uses every core for up to its time limit; a second
        // one would only halve the rate of both.
        const running = jobs().list({ active: true }).find((job) => job.type === MINE_JOB_TYPE);
        if (running) {
          const conflict: IApiError = { statusCode: 409, error: 'Conflict', code: 'CREATE3_MINE_BUSY', message: 'A salt is already being mined; cancel it before starting another', details: { jobId: running.id } };
          return reply.status(409).send(conflict);
        }
        const job = jobs().start(MINE_JOB_TYPE, { stepId: body.stepId, prefix: body.prefix, protection: body.protection, caller: body.caller, chainId: body.chainId }, (ctx) => mineCreate3Salt(execute, body, ctx));
        return reply.status(200).send({ data: { jobId: job.id } });
      } catch (error) { return sendCaughtError(reply, error, 'DEPLOYMENT_TYPE_OP_FAILED' as never, 'Failed to start salt mining'); }
    },
    benchmarkCreate3Salt: async (_request: FastifyRequest, reply: FastifyReply): Promise<IApiResponse<BenchmarkCreate3SaltData>> => {
      try { return reply.status(200).send({ data: { saltsPerSecond: await measuredRate() } }); }
      catch (error) {
        if (error instanceof IgniteError && error.code === 'CREATE3_MINE_BUSY')
          return reply.status(409).send({ statusCode: 409, error: 'Conflict', code: error.code, message: error.message } satisfies IApiError);
        return sendCaughtError(reply, error, 'DEPLOYMENT_TYPE_OP_FAILED' as never, 'Failed to benchmark salt mining');
      }
    },
  } as const;
}

export const deploymentTypeHandlers = createDeploymentTypeHandlers();
