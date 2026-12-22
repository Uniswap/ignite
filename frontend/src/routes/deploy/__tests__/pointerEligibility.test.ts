// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import type { DeployDraftState } from '../../../store/features/deployments/types';
import {
  callArgumentPointerSteps,
  callTargetPointerSteps,
  dependentPlanStepIds,
  partitionDeterministicChains,
  eligiblePointerSteps,
} from '../pointerEligibility';

const draft = (): DeployDraftState => ({
  contracts: ['A', 'B', 'C'].map((id) => ({
    id,
    repoPathOrUrl: '/repo',
    frameworkId: 'foundry',
    artifactPath: `${id}.json`,
    contractName: id,
    sourcePath: `${id}.sol`,
  })),
  chains: [],
  rpcSelection: {},
  explorerSelection: {},
  signers: {},
  unseenIds: [],
  steps: ['A', 'B', 'C'].map((id) => ({
    id: `deploy-${id}`,
    kind: 'deploy' as const,
    contractId: id,
  })),
  deployExtras: {},
});

describe('eligiblePointerSteps', () => {
  it('allows only earlier plain-create deploys from a plain create step', () => {
    const state = draft();
    expect(eligiblePointerSteps(state, 'deploy-B')).toEqual([
      { stepId: 'deploy-A', label: 'A' },
      {
        stepId: 'deploy-C',
        label: 'C',
        disabledReason:
          'Later plain-create step — address unknown at prediction time',
      },
    ]);
  });

  it('allows deterministic targets anywhere but prevents prediction cycles', () => {
    const state = draft();
    state.deployExtras['deploy-A'] = {
      strategy: { kind: 'plugin', pluginId: 'deterministic' },
    };
    state.deployExtras['deploy-B'] = {
      strategy: { kind: 'plugin', pluginId: 'deterministic' },
    };
    state.steps[0].args = {
      target: { $ref: { kind: 'step', stepId: 'deploy-B' } },
    };
    const options = eligiblePointerSteps(state, 'deploy-B');
    expect(
      options.find((option) => option.stepId === 'deploy-A')?.disabledReason
    ).toBe('Would create a prediction cycle');
  });

  it('allows an earlier plain-create target from a deterministic step and blocks a later one', () => {
    const state = draft();
    state.deployExtras['deploy-B'] = {
      strategy: { kind: 'plugin', pluginId: 'deterministic' },
    };

    expect(eligiblePointerSteps(state, 'deploy-B')).toEqual([
      { stepId: 'deploy-A', label: 'A' },
      {
        stepId: 'deploy-C',
        label: 'C',
        disabledReason: 'Later plain-create step — lands after this deployment',
      },
    ]);
  });

  it('blocks a forward deterministic target that is dynamic on a selected chain', () => {
    const state = draft();
    state.chains = [1];
    state.deployExtras['deploy-B'] = {
      strategy: { kind: 'plugin', pluginId: 'deterministic' },
    };
    state.deployExtras['deploy-C'] = {
      strategy: { kind: 'plugin', pluginId: 'deterministic' },
    };
    state.steps[2].args = {
      box: { $ref: { kind: 'step', stepId: 'deploy-A' } },
    };

    expect(
      eligiblePointerSteps(state, 'deploy-B').find(
        (option) => option.stepId === 'deploy-C'
      )
    ).toEqual({
      stepId: 'deploy-C',
      label: 'C',
      disabledReason:
        'Later dynamic deterministic step — lands after this deployment',
    });
  });

  it('partitions dynamic deterministic steps per chain after args and library merges', () => {
    const state = draft();
    state.chains = [1, 2];
    state.deployExtras['deploy-B'] = {
      strategy: { kind: 'plugin', pluginId: 'deterministic' },
    };
    state.steps[1].argsPerChain = {
      '1': { box: { $ref: { kind: 'step', stepId: 'deploy-A' } } },
    };
    state.deployExtras['deploy-C'] = {
      strategy: { kind: 'plugin', pluginId: 'deterministic' },
      librariesPerChain: {
        '2': { 'src/Box.sol:Box': { kind: 'step', stepId: 'deploy-A' } },
      },
    };

    expect(partitionDeterministicChains(state, 'deploy-B')).toEqual({
      staticChains: [2],
      dynamicChains: [1],
    });
    expect(partitionDeterministicChains(state, 'deploy-C')).toEqual({
      staticChains: [1],
      dynamicChains: [2],
    });
  });

  it('finds plan dependents through arguments, call targets, and library bindings', () => {
    expect(
      dependentPlanStepIds(
        [
          { id: 'source', kind: 'deploy', contractId: 'A' },
          {
            id: 'args',
            kind: 'deploy',
            contractId: 'B',
            args: { owner: { $ref: { kind: 'step', stepId: 'source' } } },
          },
          {
            id: 'target',
            kind: 'call',
            target: { kind: 'step', stepId: 'source' },
          },
          {
            id: 'library',
            kind: 'deploy',
            contractId: 'C',
            libraries: { Lib: { kind: 'step', stepId: 'source' } },
          },
        ],
        'source'
      )
    ).toEqual(['args', 'target', 'library']);
  });

  it('offers an earlier raw initcode call as a call target, but not a later one', () => {
    const state = draft();
    const create2 = { mode: 'create' as const, initcode: '0x60' as `0x${string}`, abi: [] };
    state.steps.splice(1, 0,
      { id: 'factory', kind: 'call', target: { kind: 'address', address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' }, create2 },
      { id: 'call', kind: 'call', target: null },
      { id: 'later-factory', kind: 'call', target: { kind: 'address', address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' }, create2 },
    );

    const options = callTargetPointerSteps(state, 'call');
    expect(options).toContainEqual({ stepId: 'factory', label: 'factory' });
    expect(options.map((option) => option.stepId)).not.toContain('later-factory');
  });

  it('offers an earlier raw initcode call as a deploy or call argument pointer, and shows a later one as unavailable', () => {
    const state = draft();
    const create2 = { salt: `0x${'0'.repeat(64)}` as `0x${string}`, initcode: '0x60' as `0x${string}`, abi: [] };
    state.steps.splice(1, 0,
      { id: 'factory', kind: 'call', target: { kind: 'address', address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' }, create2 },
      { id: 'call', kind: 'call', target: null },
    );
    state.steps.push({ id: 'later-factory', kind: 'call', target: { kind: 'address', address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' }, create2 });

    const deployOptions = eligiblePointerSteps(state, 'deploy-B');
    expect(deployOptions).toContainEqual({ stepId: 'factory', label: 'factory' });
    expect(deployOptions).toContainEqual({ stepId: 'later-factory', label: 'later-factory', disabledReason: 'Later raw initcode step, lands after this deployment' });
    const callOptions = callArgumentPointerSteps(state, 'call');
    expect(callOptions).toContainEqual({ stepId: 'factory', label: 'factory' });
    expect(callOptions).toContainEqual({ stepId: 'later-factory', label: 'later-factory', disabledReason: 'Later raw initcode step, lands after this call' });
    expect(callOptions.map((option) => option.stepId)).not.toContain('call');
  });

  it('treats a create2 deploy pointing at a create-mode raw initcode call as dynamic', () => {
    const state = draft();
    state.chains = [1];
    const proxy = {
      kind: 'address' as const,
      address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' as `0x${string}`,
    };
    state.steps.splice(0, 0, {
      id: 'factory',
      kind: 'call',
      target: proxy,
      create2: { mode: 'create', initcode: '0x60', abi: [] },
    });
    state.deployExtras['deploy-B'] = {
      strategy: { kind: 'create2', salt: `0x${'1'.repeat(64)}` },
    };
    state.steps[2].args = {
      factory: { $ref: { kind: 'step', stepId: 'factory' } },
    };

    // StrategySection only shows "Predict addresses" for static chains.
    expect(partitionDeterministicChains(state, 'deploy-B')).toEqual({
      staticChains: [],
      dynamicChains: [1],
    });
  });

  it('treats a create2-mode raw initcode call as a deterministic consumer and producer', () => {
    const state = draft();
    state.chains = [1];
    const proxy = {
      kind: 'address' as const,
      address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' as `0x${string}`,
    };
    const salt = `0x${'0'.repeat(64)}` as `0x${string}`;
    const inputs = [{ name: 'owner', type: 'address' }];
    // deploy-A is a plain create, so a create2 call taking it is dynamic, and
    // so is a create2 deploy that takes that call.
    state.steps.splice(1, 0, {
      id: 'wrapper',
      kind: 'call',
      target: proxy,
      create2: { salt, initcode: '0x60', inputs, abi: [] },
      args: { owner: { $ref: { kind: 'step', stepId: 'deploy-A' } } },
    });
    state.deployExtras['deploy-B'] = {
      strategy: { kind: 'create2', salt: `0x${'1'.repeat(64)}` },
    };
    state.steps[2].args = {
      wrapper: { $ref: { kind: 'step', stepId: 'wrapper' } },
    };
    expect(partitionDeterministicChains(state, 'wrapper')).toEqual({
      staticChains: [],
      dynamicChains: [1],
    });
    expect(partitionDeterministicChains(state, 'deploy-B')).toEqual({
      staticChains: [],
      dynamicChains: [1],
    });
  });

  it('keeps a create2 deploy predictable when it points at a static create2-mode raw initcode call', () => {
    const state = draft();
    state.chains = [1];
    const proxy = {
      kind: 'address' as const,
      address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' as `0x${string}`,
    };
    state.steps.splice(0, 0, {
      id: 'factory',
      kind: 'call',
      target: proxy,
      create2: { salt: `0x${'0'.repeat(64)}`, initcode: '0x60', abi: [] },
    });
    state.deployExtras['deploy-B'] = {
      strategy: { kind: 'create2', salt: `0x${'1'.repeat(64)}` },
    };
    state.steps[2].args = {
      factory: { $ref: { kind: 'step', stepId: 'factory' } },
    };

    expect(partitionDeterministicChains(state, 'factory')).toEqual({
      staticChains: [1],
      dynamicChains: [],
    });
    expect(partitionDeterministicChains(state, 'deploy-B')).toEqual({
      staticChains: [1],
      dynamicChains: [],
    });
  });

  it('explains why later call targets are unavailable but permits static deterministic argument pointers', () => {
    const state = draft();
    state.steps.splice(1, 0, { id: 'call', kind: 'call', target: null });
    state.deployExtras['deploy-C'] = {
      strategy: { kind: 'create2', salt: `0x${'1'.repeat(64)}` },
    };

    expect(callTargetPointerSteps(state, 'call')).toEqual([
      { stepId: 'deploy-A', label: 'A' },
      {
        stepId: 'deploy-B',
        label: 'B',
        disabledReason: 'Later plain-create step — lands after this call',
      },
      {
        stepId: 'deploy-C',
        label: 'C',
        disabledReason: 'Later deterministic step — lands after this call',
      },
    ]);
    expect(callArgumentPointerSteps(state, 'call')).toEqual([
      { stepId: 'deploy-A', label: 'A' },
      {
        stepId: 'deploy-B',
        label: 'B',
        disabledReason:
          'Later plain-create step — address unknown at prediction time',
      },
      { stepId: 'deploy-C', label: 'C' },
    ]);
  });

  it('blocks a plain-create or call from pointing forward to a dynamic deployment', () => {
    const state = draft();
    state.chains = [1];
    state.deployExtras['deploy-C'] = {
      strategy: { kind: 'plugin', pluginId: 'deterministic' },
    };
    state.steps[2].args = {
      box: { $ref: { kind: 'step', stepId: 'deploy-A' } },
    };
    expect(eligiblePointerSteps(state, 'deploy-B').find((option) => option.stepId === 'deploy-C')).toMatchObject({
      disabledReason:
        'Later dynamic deterministic step — lands after this deployment',
    });

    state.steps.splice(1, 0, { id: 'call', kind: 'call', target: null });
    expect(callTargetPointerSteps(state, 'call').find((option) => option.stepId === 'deploy-C')).toMatchObject({
      disabledReason: 'Later dynamic deterministic step — lands after this call',
    });
    expect(callArgumentPointerSteps(state, 'call').find((option) => option.stepId === 'deploy-C')).toMatchObject({
      disabledReason: 'Later dynamic deterministic step — lands after this call',
    });
  });
});
