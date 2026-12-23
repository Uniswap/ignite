import type { FastifyReply, FastifyRequest } from 'fastify';
import type {
  CreateRunData,
  CreateRunRequest,
  GetDeploymentArtifactData,
  GetRunData,
  IApiResponse,
  ListRunsData,
  ListRunsQuery,
  PrepareStepData,
  PrepareStepRequest,
  ResolveLaneRequest,
  RunRecord,
  ValidateDeploymentData,
  ValidateDeploymentRequest,
  StorageSlotChangesData,
  StorageSlotChangesRequest,
  EventSignatureData,
  EventSignatureQuery,
  WorkflowDocument,
  WorkflowRunBinding,
  WorkflowRunRequest,
  ExternalResolution,
} from '@ignite/api';
import {
  effectiveSalt,
  initcodeHashOf,
  predictCreate2Address,
} from '../deployments/create2.js';
import {
  buildInitcode,
  buildRuntimeCode,
  predictPlanAddresses,
} from '../deployments/schedule.js';
import { dynamicDeterministicStepIds, mergeArgs, mergeCallTarget, mergeLibraries, planWithSteps, stepsWithDependencies, validateDependencies } from '../deployments/resolver.js';
import { ArtifactFreezeService } from '../deployments/ArtifactFreezeService.js';
import { DeploymentTypeService } from '../deployments/DeploymentTypeService.js';
import { renderArtifact } from '../deployments/artifact.js';
import { VerificationQueue } from '../verifications/VerificationQueue.js';
import { DeployEngine } from '../deployments/DeployEngine.js';
import { ErrorCodes, IgniteError } from '../types/errors.js';
import { ProfileManager } from '../filesystem/ProfileManager.js';
import { sendCaughtError } from './utils/errors.js';
import { RepoService } from '../repos/RepoService.js';
import { WorkflowHttpError, readWorkflowDocument } from './workflows.js';
import { InstalledWorkflowStore } from '../workflows/InstalledWorkflowStore.js';
import { LocalWorkflowStore } from '../workflows/LocalWorkflowStore.js';
import { storageSlotChanges } from '../deployments/validation.js';
import { resolveBookPointers } from '../addressBook/BookResolver.js';
import { lookupEventSignature } from '../deployments/eventSignatures.js';

type ProfileSource = { getCurrentProfile(): string };
type RunIdParams = { runId: string };
type ResolveLaneParams = { runId: string; chainId: string };
let storageTraceInFlight = false;
export interface DeploymentHandlerDeps {
  engine: Pick<DeployEngine, 'launch' | 'resolveLane' | 'resume' | 'abort'>;
  getProfileManager: () => Promise<ProfileSource>;
  validate: DeployEngine['launch'] extends never
    ? never
    : (
        plan: ValidateDeploymentRequest['plan'],
        rpc: ValidateDeploymentRequest['rpcSelection'],
        opts?: {
          profileId?: string;
          launch?: boolean;
          explorerSelection?: Record<string, string[]>;
          workflow?: { document: WorkflowDocument; binding: WorkflowRunBinding };
        }
        ) => Promise<{ report: ValidateDeploymentData; frozen: unknown; bookResolutions?: ValidateDeploymentData['bookResolutions']; bookHashes?: ValidateDeploymentData['bookHashes'] }>;
  getRun: (profileId: string, runId: string) => Promise<RunRecord | undefined>;
  findRunByIdempotencyKey: (profileId: string, idempotencyKey: string) => Promise<RunRecord | undefined>;
  listVerifications: (
    profileId: string,
    runId: string
  ) => Promise<import('@ignite/api').VerificationTask[]>;
  listRuns: (
    profileId: string
  ) => Promise<{ runs: ListRunsData['runs']; unreadable: string[] }>;
  freezeInputs: (
    profileId: string,
    contracts: PrepareStepRequest['contracts']
  ) => Promise<import('@ignite/api').FrozenInputs>;
  deploymentTypes: Pick<DeploymentTypeService, 'prepare'>;
  readWorkflow: (repoPathOrUrl: string, name: string) => Promise<{ document: WorkflowDocument; raw: string; docHash: string }>;
  installedWorkflows: Pick<InstalledWorkflowStore, 'get'>;
  localWorkflows: Pick<LocalWorkflowStore, 'read'>;
  storageSlotChanges: (
    plan: StorageSlotChangesRequest['plan'],
    rpcSelection: StorageSlotChangesRequest['rpcSelection'],
    chainId: number,
    stepId: string,
    baseBlock?: number,
    opts?: { profileId?: string; bookBinding?: StorageSlotChangesRequest['workflow'] },
  ) => Promise<StorageSlotChangesData>;
  resolveBookPointers: typeof resolveBookPointers;
  lookupEventSignature: (topic0: EventSignatureQuery['topic0']) => Promise<string | undefined>;
}

export function createDeploymentHandlers(
  deps?: Partial<DeploymentHandlerDeps>
) {
  // Resolve the singleton per request. Tests and process lifecycle recovery
  // replace it after shutdown; capturing it while the API module loads would
  // keep routing requests into the stopped engine (and its stale signer/WS
  // dependencies).
  const engine = () => deps?.engine ?? DeployEngine.getInstance();
  const d: DeploymentHandlerDeps = {
    engine: engine(),
    getProfileManager:
      deps?.getProfileManager ?? (() => ProfileManager.getInstance()),
    validate:
      deps?.validate ??
      ((plan, rpc, opts) =>
        DeployEngine.getInstance().validatePlan(plan, rpc, opts)),
    getRun:
      deps?.getRun ??
      ((profileId, runId) => DeployEngine.getInstance().get(profileId, runId)),
    findRunByIdempotencyKey:
      deps?.findRunByIdempotencyKey ??
      (deps?.engine
        ? async () => undefined
        : (profileId, idempotencyKey) => DeployEngine.getInstance().findByIdempotencyKey(profileId, idempotencyKey)),
    listRuns:
      deps?.listRuns ??
      ((profileId) => DeployEngine.getInstance().list(profileId)),
    listVerifications:
      deps?.listVerifications ??
      ((profileId, runId) =>
        VerificationQueue.getInstance().store.list(profileId, { runId })),
    freezeInputs:
      deps?.freezeInputs ??
      ((profile, contracts) =>
        new ArtifactFreezeService().freezeInputs(profile, contracts)),
    deploymentTypes:
      deps?.deploymentTypes ?? DeploymentTypeService.getInstance(),
    readWorkflow:
      deps?.readWorkflow ?? ((repoPathOrUrl, name) => readWorkflowDocument(RepoService.getInstance(), repoPathOrUrl, name, process.env.NODE_ENV === 'development')),
    installedWorkflows: deps?.installedWorkflows ?? new InstalledWorkflowStore(),
    localWorkflows: deps?.localWorkflows ?? new LocalWorkflowStore(),
    storageSlotChanges:
      deps?.storageSlotChanges ??
      ((plan, rpcSelection, chainId, stepId, baseBlock, opts) =>
        storageSlotChanges(plan, rpcSelection, chainId, stepId, baseBlock, opts)),
    lookupEventSignature: deps?.lookupEventSignature ?? lookupEventSignature,
    resolveBookPointers: deps?.resolveBookPointers ?? resolveBookPointers,
  };
  const profileId = async () =>
    (await d.getProfileManager()).getCurrentProfile();
  const notFound = (reply: FastifyReply, message: string) =>
    reply
      .status(404)
      .send({
        statusCode: 404,
        error: 'Not Found',
        code: ErrorCodes.DEPLOYMENT_RUN_NOT_FOUND,
        message,
      });
  const deploymentError = (reply: FastifyReply, error: unknown): any => {
    if (error instanceof WorkflowHttpError) {
      return reply.status(error.statusCode).send({ statusCode: error.statusCode, error: error.statusCode === 404 ? 'Not Found' : error.statusCode === 422 ? 'Unprocessable Entity' : error.statusCode === 409 ? 'Conflict' : 'Bad Request', code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) });
    }
    if (error instanceof IgniteError) {
      const status =
        error.code === ErrorCodes.PLUGIN_PREPARE_MISMATCH
          ? 500
          : error.code === ErrorCodes.DEPLOYMENT_RUN_NOT_FOUND
            ? 404
          : error.code === ErrorCodes.STALE_RESOLVE ||
              error.code === ErrorCodes.DEPLOYMENT_STORAGE_TRACE_BUSY
              ? 409
              : error.code === 'BOOK_OUT_OF_SYNC'
                ? 409
              : 400;
      return reply
        .status(status)
        .send({
          statusCode: status,
          error:
            status === 404
              ? 'Not Found'
              : status === 409
                ? 'Conflict'
                : 'Bad Request',
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        });
    }
    return sendCaughtError(
      reply,
      error,
      ErrorCodes.DEPLOYMENT_VALIDATION_FAILED,
      'Deployment request failed'
    );
  };
  // Capture the profile before this fence. RepoService.getFile still resolves its
  // own current profile internally; that pre-existing behavior is out of scope.
  const workflowContext = async (profile: string, workflow: WorkflowRunRequest | undefined, plan: ValidateDeploymentRequest['plan']) => {
    if (!workflow) return undefined;
    const read = workflow.local
      ? await d.localWorkflows.read(profile, workflow.name)
      : await d.readWorkflow(workflow.repoPathOrUrl, workflow.name);
    if (workflow.local) {
      const undeclared = workflow.hooks.filter((hook) => !read.document.outputs.hooks.includes(hook));
      if (undeclared.length > 0) throw new IgniteError('Selected hooks are not declared by the workflow', 'WORKFLOW_HOOK_NOT_DECLARED', { pluginIds: undeclared });
      validateExternalResolutions(plan, workflow.resolutions ?? []);
      return { document: read.document, binding: { ...workflow, docHash: read.docHash } };
    }
    const installed = await d.installedWorkflows.get(profile, workflow.repoPathOrUrl, workflow.name);
    if (!installed?.installed || installed.installed.docHash !== read.docHash)
      throw new WorkflowHttpError(409, 'WORKFLOW_OUT_OF_SYNC', `Workflow ${workflow.name} is out of sync; install or update it before running`);
    const undeclared = workflow.hooks.filter((hook) => !read.document.outputs.hooks.includes(hook));
    if (undeclared.length > 0) throw new IgniteError('Selected hooks are not declared by the workflow', 'WORKFLOW_HOOK_NOT_DECLARED', { pluginIds: undeclared });
    validateExternalResolutions(plan, workflow.resolutions ?? []);
    return { document: read.document, binding: { ...workflow, docHash: read.docHash } };
  };
  return {
    validateDeployment: async (
      request: FastifyRequest<{ Body: ValidateDeploymentRequest }>,
      reply: FastifyReply
    ): Promise<IApiResponse<ValidateDeploymentData>> => {
      try {
        const currentProfileId = await profileId();
        const workflow = await workflowContext(currentProfileId, request.body.workflow, request.body.plan);
        const result = await d.validate(
          request.body.plan,
          request.body.rpcSelection,
          {
            profileId: currentProfileId,
            explorerSelection: request.body.explorerSelection,
            ...(workflow ? { workflow } : {}),
          }
        );
        return reply
          .status(200)
          .send({
            data: {
              chains: result.report.chains,
              frozenCandidates:
                result.frozen as ValidateDeploymentData['frozenCandidates'],
              ...(result.report.run ? { run: result.report.run } : {}),
              ...(result.bookResolutions ? { bookResolutions: result.bookResolutions } : {}),
              ...(result.bookHashes ? { bookHashes: result.bookHashes } : {}),
            },
          });
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
    getStorageSlotChanges: async (
      request: FastifyRequest<{ Body: StorageSlotChangesRequest }>,
      reply: FastifyReply,
    ): Promise<IApiResponse<StorageSlotChangesData>> => {
      let ownsStorageTrace = false;
      try {
        if (storageTraceInFlight)
          throw new IgniteError(
            'A storage trace is already running. Try again after it finishes.',
            ErrorCodes.DEPLOYMENT_STORAGE_TRACE_BUSY,
          );
        storageTraceInFlight = true;
        ownsStorageTrace = true;
        const body = request.body;
        const data = await d.storageSlotChanges(
          body.plan,
          body.rpcSelection,
          body.chainId,
          body.stepId,
          body.baseBlock,
          { profileId: await profileId(), ...(body.workflow ? { bookBinding: body.workflow } : {}) },
        );
        return reply.status(200).send({ data });
      } catch (error) {
        return deploymentError(reply, error instanceof IgniteError ? error : new IgniteError(
          error instanceof Error ? error.message : String(error),
          ErrorCodes.DEPLOYMENT_VALIDATION_FAILED,
        ));
      } finally {
        if (ownsStorageTrace) storageTraceInFlight = false;
      }
    },
    lookupEventSignature: async (
      request: FastifyRequest<{ Querystring: EventSignatureQuery }>,
      reply: FastifyReply,
    ): Promise<IApiResponse<EventSignatureData>> => {
      try {
        const signature = await d.lookupEventSignature(request.query.topic0);
        return reply.status(200).send({ data: signature ? { signature } : {} });
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
    prepareDeploymentStep: async (
      request: FastifyRequest<{ Body: PrepareStepRequest }>,
      reply: FastifyReply
    ): Promise<IApiResponse<PrepareStepData>> => {
      try {
        const body = request.body;
        const candidate = body.steps.find((item) => item.id === body.stepId);
        if (!candidate || candidate.kind !== 'deploy')
          throw new IgniteError(
            'stepId must name a deploy step',
            'POINTER_NOT_CONCRETE'
          );
        const draftPlan = {
          schemaVersion: 1 as const,
          contracts: body.contracts,
          steps: body.steps,
          chains: body.chainIds,
          signers: body.signers ?? {},
        };
        try {
          validateDependencies(draftPlan);
        } catch (error) {
          throw mapPreparePointerError(error, draftPlan);
        }
        for (const chainId of body.chainIds) {
          if (dynamicDeterministicStepIds(draftPlan, chainId).has(candidate.id))
            throw new IgniteError(
              `Salt for ${candidate.id} is mined during the run on chain ${chainId}`,
              'POINTER_NOT_CONCRETE',
              { stepId: candidate.id, chainId }
            );
        }
        // Freezing the submitted context is deliberately server-authoritative;
        // resolving only a client-provided address map would bypass §3 rules.
        const profile = await profileId();
        const frozen = await d.freezeInputs(profile, body.contracts);
        // $book pointers resolve against the bound workflow's book, the same
        // way validation resolves them, before any argument is encoded. Only
        // this step and the steps it points at are resolved and predicted, so
        // an unresolved entry elsewhere in the draft does not block it.
        const scoped = planWithSteps(
          draftPlan,
          stepsWithDependencies(draftPlan, [candidate.id], body.chainIds)
        );
        const plan = (await d.resolveBookPointers(scoped, frozen, profile, body.workflow)).plan;
        const step = plan.steps.find((item) => item.id === candidate.id) as typeof candidate;
        const input = frozen[step.contractId];
        if (!input)
          throw new IgniteError(
            `Frozen input for ${step.contractId} is missing`,
            'CONTRACT_INPUT_NOT_FOUND'
          );
        const predictionPlan =
          step.strategy?.kind === 'plugin'
            ? {
                ...plan,
                steps: plan.steps.map((item) =>
                  item.id === step.id
                    ? { ...item, strategy: { kind: 'create' as const } }
                    : item
                ),
              }
            : plan;
        const chains: PrepareStepData['chains'] = {};
        for (const chainId of body.chainIds) {
          let predictions: ReturnType<typeof predictPlanAddresses>;
          try {
            predictions = predictPlanAddresses(predictionPlan, frozen, chainId);
          } catch (error) {
            throw mapPreparePointerError(error, plan);
          }
          let initcode: `0x${string}`;
          let runtimeBytecode: `0x${string}` | undefined;
          try {
            initcode = buildInitcode(
              step,
              input,
              chainId,
              (id) =>
                predictions[id]?.predictedAddress ??
                (() => {
                  throw new Error(`Missing predicted pointer ${id}`);
                })(),
              { frozen, contracts: predictionPlan.contracts }
            );
            runtimeBytecode = buildRuntimeCode(
              step,
              input,
              chainId,
              (id) => predictions[id]?.predictedAddress ?? (() => { throw new Error(`Missing predicted pointer ${id}`); })(),
              { frozen, contracts: predictionPlan.contracts }
            );
          } catch (error) {
            throw mapPreparePointerError(error, plan);
          }
          const initcodeHash = initcodeHashOf(initcode);
          if (step.strategy?.kind === 'plugin') {
            const prepared = await d.deploymentTypes.prepare(
              step.strategy.pluginId,
              { chainId, initcode, ...(runtimeBytecode === undefined ? {} : { runtimeBytecode }), params: step.strategy.params }
            );
            const predictedAddress = predictCreate2Address(
              prepared.salt,
              initcodeHash
            );
            if (
              prepared.predictedAddress.toLowerCase() !==
              predictedAddress.toLowerCase()
            )
              throw new IgniteError(
                'Deployment-type plugin returned an address that does not match its salt and initcode',
                ErrorCodes.PLUGIN_PREPARE_MISMATCH
              );
            chains[String(chainId)] = {
              salt: prepared.salt,
              predictedAddress,
              initcodeHash,
              notes: prepared.notes,
            };
            continue;
          }
          if (step.strategy?.kind !== 'create2' && step.strategy?.kind !== 'create3')
            throw new IgniteError(
              'Only create2, create3 and plugin steps can be prepared',
              'PREPARE_STRATEGY_INVALID'
            );
          const salt = effectiveSalt(step.strategy, chainId);
          if (!salt)
            throw new IgniteError(
              `No ${step.strategy.kind} salt is available for chain ${chainId}`,
              'CREATE2_SALT_REQUIRED'
            );
          chains[String(chainId)] = {
            salt,
            initcodeHash,
            predictedAddress: step.strategy.kind === 'create3'
              ? (predictions[step.id]?.predictedAddress ?? (() => { throw new IgniteError(`No create3 prediction for ${step.id} on chain ${chainId}`, 'CREATE3_PREDICTION_FAILED'); })())
              : predictCreate2Address(salt, initcodeHash),
            notes: [],
          };
        }
        return reply.status(200).send({ data: { chains } });
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
    createDeploymentRun: async (
      request: FastifyRequest<{ Body: CreateRunRequest }>,
      reply: FastifyReply
    ): Promise<IApiResponse<CreateRunData>> => {
      try {
        const currentProfileId = await profileId();
        const existing = await d.findRunByIdempotencyKey(currentProfileId, request.body.idempotencyKey);
        if (existing) return reply.status(200).send({ data: { run: existing } });
        const workflow = await workflowContext(currentProfileId, request.body.workflow, request.body.plan);
        const run = await engine().launch({
          profileId: currentProfileId,
          plan: request.body.plan,
          rpcSelection: request.body.rpcSelection,
          explorerSelection: request.body.explorerSelection,
          name: request.body.name,
          idempotencyKey: request.body.idempotencyKey,
          expectedBookHash: request.body.expectedBookHash,
          ...(workflow ? { workflow: workflow.binding, workflowDocument: workflow.document } : {}),
        });
        return reply.status(200).send({ data: { run } });
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
    listDeploymentRuns: async (
      request: FastifyRequest<{ Querystring: ListRunsQuery }>,
      reply: FastifyReply
    ): Promise<IApiResponse<ListRunsData>> => {
      try {
        const data = await d.listRuns(await profileId());
        const active = request.query.active;
        return reply
          .status(200)
          .send({
            data: {
              unreadable: data.unreadable,
              runs:
                active === undefined
                  ? data.runs
                  : data.runs.filter((run) =>
                      active === 'true'
                        ? ['running', 'paused'].includes(run.status)
                        : !['running', 'paused'].includes(run.status)
                    ),
            },
          });
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
    getDeploymentRun: async (
      request: FastifyRequest<{ Params: RunIdParams }>,
      reply: FastifyReply
    ): Promise<IApiResponse<GetRunData>> => {
      try {
        const run = await d.getRun(await profileId(), request.params.runId);
        return run
          ? reply.status(200).send({ data: { run } })
          : notFound(reply, 'Deployment run not found');
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
    resolveDeploymentLane: async (
      request: FastifyRequest<{
        Params: ResolveLaneParams;
        Body: ResolveLaneRequest;
      }>,
      reply: FastifyReply
    ): Promise<IApiResponse<GetRunData>> => {
      try {
        const run = await engine().resolveLane(
          await profileId(),
          request.params.runId,
          Number(request.params.chainId),
          request.body
        );
        return reply.status(200).send({ data: { run } });
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
    resumeDeploymentRun: async (
      request: FastifyRequest<{ Params: RunIdParams }>,
      reply: FastifyReply
    ): Promise<IApiResponse<GetRunData>> => {
      try {
        const run = await engine().resume(
          await profileId(),
          request.params.runId
        );
        return reply.status(200).send({ data: { run } });
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
    abortDeploymentRun: async (
      request: FastifyRequest<{ Params: RunIdParams }>,
      reply: FastifyReply
    ): Promise<IApiResponse<GetRunData>> => {
      try {
        const run = await engine().abort(
          await profileId(),
          request.params.runId
        );
        return reply.status(200).send({ data: { run } });
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
    getDeploymentArtifact: async (
      request: FastifyRequest<{ Params: RunIdParams }>,
      reply: FastifyReply
    ): Promise<IApiResponse<GetDeploymentArtifactData>> => {
      try {
        const profile = await profileId();
        const run = await d.getRun(profile, request.params.runId);
        if (
          !run ||
          !Object.values(run.lanes).some(
            (lane) => lane.status === 'completed' || lane.status === 'aborted'
          )
        )
          return notFound(reply, 'Deployment artifact is not available yet');
        return reply
          .status(200)
          .send({
            data: {
              artifact: renderArtifact(
                run,
                await d.listVerifications(profile, run.id)
              ),
            },
          });
      } catch (error) {
        return deploymentError(reply, error);
      }
    },
  };
}

export const deploymentHandlers = createDeploymentHandlers();

export function validateExternalResolutions(plan: ValidateDeploymentRequest['plan'], resolutions: ExternalResolution[]): void {
  for (const resolution of resolutions) {
    const step = plan.steps.find((candidate) => candidate.id === resolution.stepId);
    let value: unknown;
    if (!step || !plan.chains.includes(resolution.chainId)) {
      throw new IgniteError('Workflow resolution does not name a submitted step and chain', 'WORKFLOW_RESOLUTION_MISMATCH', { stepId: resolution.stepId, chainId: resolution.chainId, path: resolution.path });
    }
    const tokens = resolution.path.slice(1).split('/').map((token) => token.replaceAll('~1', '/').replaceAll('~0', '~'));
    if (tokens[0] === 'target' && tokens.length === 1 && step.kind === 'call') {
      const target = mergeCallTarget(step, resolution.chainId);
      value = target.kind === 'address' ? target.address : undefined;
    } else if (tokens[0] === 'libraries' && tokens.length === 2 && step.kind === 'deploy') {
      const binding = mergeLibraries(step, resolution.chainId)[tokens[1]];
      value = binding?.kind === 'address' ? binding.address : undefined;
    } else if (tokens[0] === 'args' && tokens.length > 1) {
      value = mergeArgs(step, resolution.chainId);
      for (const token of tokens.slice(1)) {
        if (value === null || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, token)) { value = undefined; break; }
        value = (value as Record<string, unknown>)[token];
      }
    }
    if (typeof value !== 'string' || value.toLowerCase() !== resolution.address.toLowerCase()) {
      throw new IgniteError('Workflow resolution does not match the submitted per-chain plan value', 'WORKFLOW_RESOLUTION_MISMATCH', { stepId: resolution.stepId, chainId: resolution.chainId, path: resolution.path });
    }
  }
}

function mapPreparePointerError(
  error: unknown,
  plan: { steps: PrepareStepRequest['steps'] }
): unknown {
  if ((error as { code?: string })?.code === 'CREATE2_POINTER_NOT_CONCRETE') {
    return new IgniteError(
      error instanceof Error ? error.message : 'Pointer is not concrete',
      'POINTER_NOT_CONCRETE',
      (error as { details?: Record<string, unknown> }).details
    );
  }
  if ((error as { code?: string })?.code !== 'POINTER_UNRESOLVED') return error;
  const details = (error as { details?: { stepId?: string } }).details;
  const target = plan.steps.find((step) => step.id === details?.stepId);
  if (
    target?.kind === 'deploy' &&
    (!target.strategy || target.strategy.kind === 'create')
  ) {
    return new IgniteError(
      `Pointer ${details?.stepId ?? ''} is not concrete because it targets a plain create step`,
      'POINTER_NOT_CONCRETE',
      details
    );
  }
  return error;
}
