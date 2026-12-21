import { z } from 'zod';
import { V1_BASE_PATH } from './constants.js';
import { createApiResponseSchema, createRequestSchema } from '../utils/schema.js';
import { JobStartedResponseSchema } from './jobs.js';

export interface DeploymentTypeParamFieldWire {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  options?: Array<{ value: string; label: string }>;
  required?: boolean;
  description?: string;
}

export interface DeploymentTypeInfo {
  pluginId: string;
  label: string;
  description: string;
  params: DeploymentTypeParamFieldWire[];
  validateSupported: boolean;
}

export interface ListDeploymentTypesData {
  deploymentTypes: DeploymentTypeInfo[];
}

export const DeploymentTypeParamFieldWireSchema = z.object({
  key: z.string(), label: z.string(), type: z.enum(['string', 'number', 'boolean', 'select']),
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
  required: z.boolean().optional(), description: z.string().optional(),
}) satisfies z.ZodType<DeploymentTypeParamFieldWire>;

export const DeploymentTypeInfoSchema = z.object({
  pluginId: z.string(), label: z.string(), description: z.string(),
  params: z.array(DeploymentTypeParamFieldWireSchema), validateSupported: z.boolean(),
}) satisfies z.ZodType<DeploymentTypeInfo>;

export const ListDeploymentTypesResponseSchema =
  createApiResponseSchema<ListDeploymentTypesData>('ListDeploymentTypesResponseSchema')(
    z.object({ deploymentTypes: z.array(DeploymentTypeInfoSchema) }),
  );

/**
 * CreateX salt protection, as encoded in a deployCreate3 salt:
 * - sender: first 20 bytes = signer, byte 21 = 0x00 (same address on every chain)
 * - sender-chain: first 20 bytes = signer, byte 21 = 0x01 (address bound to one chain)
 * - open: first 20 bytes = zero, byte 21 = 0x00 (anyone can deploy to it)
 * - open-chain: first 20 bytes = zero, byte 21 = 0x01
 */
export type Create3SaltProtection = 'sender' | 'sender-chain' | 'open' | 'open-chain';
export const Create3SaltProtectionSchema = z.enum(['sender', 'sender-chain', 'open', 'open-chain']) satisfies z.ZodType<Create3SaltProtection>;

export interface MineCreate3SaltRequest {
  /** Deploy step the salt is for, so the UI can find the job again. */
  stepId?: string;
  prefix: string;
  protection: Create3SaltProtection;
  caller?: string;
  chainId: number;
}
export interface MineCreate3SaltResult { salt: string; predictedAddress: string }
export interface BenchmarkCreate3SaltData { saltsPerSecond: number }

export const MineCreate3SaltRequestSchema = createRequestSchema<MineCreate3SaltRequest>('MineCreate3SaltRequestSchema')(
  z.object({
    stepId: z.string().min(1).max(256).optional(),
    prefix: z.string().regex(/^(0x)?[0-9a-fA-F]{1,40}$/),
    protection: Create3SaltProtectionSchema,
    caller: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
    chainId: z.number().int().positive(),
  }).superRefine((request, ctx) => {
    if ((request.protection === 'sender' || request.protection === 'sender-chain') && !request.caller)
      ctx.addIssue({ code: 'custom', message: 'caller is required for a sender-protected salt', path: ['caller'] });
  }),
);
export const BenchmarkCreate3SaltResponseSchema =
  createApiResponseSchema<BenchmarkCreate3SaltData>('BenchmarkCreate3SaltResponseSchema')(
    z.object({ saltsPerSecond: z.number().positive() }),
  );

export const deploymentTypeRoutes = {
  mineCreate3Salt: {
    method: 'POST' as const,
    path: `${V1_BASE_PATH}/deployment-types/create3/mine`,
    schema: { tags: ['deployments'], body: MineCreate3SaltRequestSchema, response: { 200: JobStartedResponseSchema } },
  },
  benchmarkCreate3Salt: {
    method: 'POST' as const,
    path: `${V1_BASE_PATH}/deployment-types/create3/benchmark`,
    schema: { tags: ['deployments'], response: { 200: BenchmarkCreate3SaltResponseSchema } },
  },
  listDeploymentTypes: {
    method: 'GET' as const,
    path: `${V1_BASE_PATH}/deployment-types`,
    schema: { tags: ['deployments'], response: { 200: ListDeploymentTypesResponseSchema } },
  },
} as const;
