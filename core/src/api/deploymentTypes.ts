import type { FastifyReply, FastifyRequest } from 'fastify';
import type { BenchmarkCreate3SaltData, IApiResponse, JobStartedData, ListDeploymentTypesData, MineCreate3SaltRequest } from '@ignite/api';
import { DeploymentTypeService } from '../deployments/DeploymentTypeService.js';
import { benchmarkCreate3Salt, mineCreate3Salt, type ExecutePlugin } from '../deployments/create3Mining.js';
import { JobManager } from '../jobs/JobManager.js';
import { PluginExecutor } from '../plugins/containers/PluginExecutor.js';
import { sendCaughtError } from './utils/errors.js';

export interface DeploymentTypeHandlerDeps {
  jobs: Pick<JobManager, 'start'>;
  execute: ExecutePlugin;
}

export function createDeploymentTypeHandlers(deps?: Partial<DeploymentTypeHandlerDeps>) {
  const jobs = () => deps?.jobs ?? JobManager.getInstance();
  const execute: ExecutePlugin = deps?.execute ?? ((id, operation, options, opts) => PluginExecutor.getInstance().execute(id, operation, options, opts));
  return {
    listDeploymentTypes: async (_request: FastifyRequest, reply: FastifyReply): Promise<IApiResponse<ListDeploymentTypesData>> => {
      try { return reply.status(200).send({ data: { deploymentTypes: await DeploymentTypeService.getInstance().list() } }); }
      catch (error) { return sendCaughtError(reply, error, 'DEPLOYMENT_TYPE_OP_FAILED' as never, 'Failed to list deployment types'); }
    },
    mineCreate3Salt: async (request: FastifyRequest<{ Body: MineCreate3SaltRequest }>, reply: FastifyReply): Promise<IApiResponse<JobStartedData>> => {
      try {
        const body = request.body;
        const job = jobs().start('create3.mine', { prefix: body.prefix, protection: body.protection, caller: body.caller, chainId: body.chainId }, (ctx) => mineCreate3Salt(execute, body, ctx));
        return reply.status(200).send({ data: { jobId: job.id } });
      } catch (error) { return sendCaughtError(reply, error, 'DEPLOYMENT_TYPE_OP_FAILED' as never, 'Failed to start salt mining'); }
    },
    benchmarkCreate3Salt: async (_request: FastifyRequest, reply: FastifyReply): Promise<IApiResponse<BenchmarkCreate3SaltData>> => {
      try { return reply.status(200).send({ data: { saltsPerSecond: await benchmarkCreate3Salt(execute) } }); }
      catch (error) { return sendCaughtError(reply, error, 'DEPLOYMENT_TYPE_OP_FAILED' as never, 'Failed to benchmark salt mining'); }
    },
  } as const;
}

export const deploymentTypeHandlers = createDeploymentTypeHandlers();
