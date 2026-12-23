import { toFunctionSignature, type AbiFunction, type AbiParameter } from 'viem';
import {
  BookPointerSchema,
  EncodedCallValueSchema,
  type ArgValues,
  type BookResolutions,
  type DeploymentPlan,
  type FrozenInputs,
  type Hex,
  type WorkflowRunBinding,
} from '@ignite/api';
import { IgniteError } from '../types/errors.js';
import { callAbiItem, callTargetAbi as resolveCallTargetAbi, mergeArgs } from '../deployments/resolver.js';
import { AddressBookService, resolveBookEntry } from './AddressBookService.js';

export interface BookResolverDeps {
  books: Pick<AddressBookService, 'contextual'>;
}

export async function resolveBookPointers(
  plan: DeploymentPlan,
  frozen: FrozenInputs,
  profileId: string,
  workflow: Pick<WorkflowRunBinding, 'repoPathOrUrl' | 'local'> | undefined,
  deps: BookResolverDeps = { books: new AddressBookService() },
): Promise<{ plan: DeploymentPlan; bookResolutions?: BookResolutions; bookHashes?: Record<string, string> }> {
  if (!containsBook(plan.steps) && !hasBookTarget(plan)) return { plan };
  const next = globalThis.structuredClone(plan);
  const needsBook = hasBookTarget(next) || next.chains.some((chainId) => next.steps.some((step) => containsBook(mergeArgs(step, chainId))));
  if (!needsBook) {
    stripBookPointers(next);
    return { plan: next };
  }
  const book = await deps.books.contextual(profileId, workflow);
  const bookResolutions: BookResolutions = {};
  for (const chainId of next.chains) {
    const resolutions: NonNullable<BookResolutions[string]> = [];
    for (const step of next.steps) {
      // A book target becomes this chain's literal address target before the
      // ABI lookup below, so calls to book entries resolve like address calls.
      if (step.kind === 'call') {
        const target = step.targetPerChain?.[String(chainId)] ?? step.target;
        if (target.kind === 'book') {
          const entry = book.file.entries.find((candidate) => candidate.name === target.name);
          const address = entry && resolveBookEntry(entry, chainId);
          if (!entry || !address)
            throw new IgniteError(`Address book entry ${target.name} is unresolved on chain ${chainId} at target`, 'BOOK_ENTRY_UNRESOLVED', { stepId: step.id, argPath: 'target', entry: target.name, chainId });
          resolutions.push({ stepId: step.id, argPath: 'target', entry: entry.name, address, source: book.source, bookHash: book.bookHash });
          (step.targetPerChain ??= {})[String(chainId)] = { kind: 'address', address };
        }
      }
      const input = step.kind === 'deploy'
        ? frozen[step.contractId]?.abi
        : resolveCallTargetAbi(next, step, chainId, frozen);
      const parameters = step.kind === 'deploy'
        ? constructorInputs(input)
        : callInputs(step, chainId, input);
      const merged = mergeArgs(step, chainId);
      for (let index = 0; index < parameters.length; index += 1) {
        const parameter = parameters[index]!;
        const key = parameter.name || `arg${index}`;
        if (!Object.prototype.hasOwnProperty.call(merged, key)) continue;
        const raw = merged[key];
        if (!containsBook(raw)) continue;
        const value = resolveValue(parameter, raw, `args.${key}`, {
          stepId: step.id,
          chainId,
          plan: next,
          frozen,
          entries: book.file.entries,
          source: book.source,
          bookHash: book.bookHash,
          resolutions,
        });
        (step.argsPerChain ??= {})[String(chainId)] = {
          ...(step.argsPerChain?.[String(chainId)] ?? {}),
          [key]: value,
        };
      }
      // No ABI means this field cannot be an ABI address position. The same
      // strict rule covers malformed call signatures before regular validation.
      for (const [key, value] of Object.entries(merged)) {
        if (containsBook(value) && !parameters.some((parameter, index) => (parameter.name || `arg${index}`) === key))
          throw invalidPosition(step.id, `args.${key}`);
      }
    }
    if (resolutions.length) bookResolutions[String(chainId)] = resolutions;
  }
  // Every chain now has an address target, so the global book target goes.
  for (const step of next.steps)
    if (step.kind === 'call' && step.target.kind === 'book') step.target = step.targetPerChain![String(next.chains[0])]!;
  stripBookPointers(next);
  return {
    plan: next,
    ...(Object.keys(bookResolutions).length ? { bookResolutions, bookHashes: { [book.sourceKey]: book.bookHash } } : {}),
  };
}

function constructorInputs(abi: unknown): AbiParameter[] {
  if (!Array.isArray(abi)) return [];
  const constructor = abi.find((entry) => entry && typeof entry === 'object' && (entry as { type?: string }).type === 'constructor') as { inputs?: AbiParameter[] } | undefined;
  return constructor?.inputs ?? [];
}

function callInputs(step: Extract<DeploymentPlan['steps'][number], { kind: 'call' }>, chainId: number, abi: unknown): readonly AbiParameter[] {
  // A raw initcode step has no signature; its args fill create2.inputs,
  // which callAbiItem exposes as a synthetic function.
  if (!step.signature && !step.create2) return [];
  try { return callAbiItem(step, chainId, abi)?.inputs ?? []; }
  catch { return []; }
}

type ResolveContext = {
  stepId: string;
  chainId: number;
  plan: DeploymentPlan;
  frozen: FrozenInputs;
  entries: Array<{ name: string; address?: Hex; perChain?: Record<string, Hex> }>;
  source: 'local' | 'repo';
  bookHash: string;
  resolutions: NonNullable<BookResolutions[string]>;
};

function resolveValue(parameter: AbiParameter, value: unknown, path: string, context: ResolveContext): unknown {
  if (hasBookKey(value)) {
    const parsed = BookPointerSchema.safeParse(value);
    if (!parsed.success) throw invalidPointer(context.stepId, path, 'Malformed $book pointer');
    if (parameter.type !== 'address') throw invalidPosition(context.stepId, path);
    const entry = context.entries.find((candidate) => candidate.name === parsed.data.$book.name);
    const address = entry && resolveBookEntry(entry, context.chainId);
    if (!entry || !address)
      throw new IgniteError(`Address book entry ${parsed.data.$book.name} is unresolved on chain ${context.chainId} at ${path}`, 'BOOK_ENTRY_UNRESOLVED', { stepId: context.stepId, argPath: path, entry: parsed.data.$book.name, chainId: context.chainId });
    context.resolutions.push({ stepId: context.stepId, argPath: path, entry: entry.name, address, source: context.source, bookHash: context.bookHash });
    return address;
  }
  if (hasEncodeKey(value)) {
    const encoded = EncodedCallValueSchema.safeParse(value);
    if (!encoded.success) throw invalidPointer(context.stepId, path, 'Malformed $encode value');
    if (parameter.type !== 'bytes') throw invalidPosition(context.stepId, path);
    const abi = context.frozen[encoded.data.$encode.contractId]?.abi;
    if (!Array.isArray(abi)) throw new IgniteError(`Encoded call contract ${encoded.data.$encode.contractId} is not frozen`, 'ENCODED_CALL_CONTRACT_NOT_FOUND', { stepId: context.stepId, argPath: path });
    const fn = abi.find((item): item is AbiFunction => {
      if (!item || typeof item !== 'object' || (item as { type?: string }).type !== 'function') return false;
      try { return toFunctionSignature(item as AbiFunction) === encoded.data.$encode.fn; } catch { return false; }
    });
    if (!fn) throw new IgniteError(`Encoded call function ${encoded.data.$encode.fn} is not in the frozen ABI`, 'ENCODED_CALL_FUNCTION_NOT_FOUND', { stepId: context.stepId, argPath: path });
    // Substitute $book pointers inside the call but keep the $encode block:
    // its other args may hold $ref step pointers that only resolve at run
    // time, and the engine encodes $encode (refs included) per chain then.
    // Encoding here would hand an unresolved $ref to the ABI encoder.
    const args: ArgValues = { ...(encoded.data.$encode.args ?? {}) };
    for (let index = 0; index < fn.inputs.length; index += 1) {
      const input = fn.inputs[index]!;
      const key = input.name || `arg${index}`;
      if (Object.prototype.hasOwnProperty.call(args, key))
        args[key] = resolveValue(input, args[key], `${path}.$encode.${key}`, context) as ArgValues[string];
    }
    return { $encode: { ...encoded.data.$encode, args } };
  }
  const array = parameter.type.match(/^(.*)\[([0-9]*)\]$/);
  if (array && Array.isArray(value))
    return value.map((item, index) => resolveValue({ ...parameter, type: array[1]! }, item, `${path}[${index}]`, context));
  if (parameter.type === 'tuple' && value && typeof value === 'object') {
    const components = (parameter as AbiParameter & { components?: readonly AbiParameter[] }).components ?? [];
    if (Array.isArray(value)) return value.map((item, index) => resolveValue(components[index]!, item, `${path}.${components[index]?.name || `arg${index}`}`, context));
    return Object.fromEntries(components.map((component, index) => {
      const key = component.name || `arg${index}`;
      return [key, resolveValue(component, (value as Record<string, unknown>)[key], `${path}.${key}`, context)];
    }));
  }
  return value;
}

function hasBookTarget(plan: DeploymentPlan): boolean {
  return plan.steps.some((step) => step.kind === 'call' && [step.target, ...Object.values(step.targetPerChain ?? {})].some((target) => target.kind === 'book'));
}

function containsBook(value: unknown): boolean {
  if (hasBookKey(value)) return true;
  if (Array.isArray(value)) return value.some(containsBook);
  return Boolean(value && typeof value === 'object' && Object.values(value as Record<string, unknown>).some(containsBook));
}

function hasBookKey(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, '$book'));
}

function hasEncodeKey(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, '$encode'));
}

function stripBookPointers(plan: DeploymentPlan): void {
  for (const step of plan.steps) {
    if (step.args) stripObject(step.args);
    if (step.argsPerChain) Object.values(step.argsPerChain).forEach(stripObject);
  }
}

function stripObject(value: Record<string, unknown>): void {
  for (const [key, child] of Object.entries(value)) {
    if (hasBookKey(child)) delete value[key];
    else if (Array.isArray(child)) value[key] = stripArray(child);
    else if (child && typeof child === 'object') stripObject(child as Record<string, unknown>);
  }
}

function stripArray(value: unknown[]): unknown[] {
  return value.flatMap((child) => {
    if (hasBookKey(child)) return [];
    if (Array.isArray(child)) return [stripArray(child)];
    if (child && typeof child === 'object') stripObject(child as Record<string, unknown>);
    return [child];
  });
}

function invalidPosition(stepId: string, argPath: string): IgniteError {
  return new IgniteError(`$book pointer at ${argPath} is only valid for address ABI inputs`, 'BOOK_POINTER_INVALID_POSITION', { stepId, argPath });
}

function invalidPointer(stepId: string, argPath: string, message: string): IgniteError {
  return new IgniteError(`${message} at ${argPath}`, 'BOOK_POINTER_INVALID', { stepId, argPath });
}
