import { useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { parseAbiItem } from 'viem';
import type { ArtifactData, CallTarget } from '@ignite/api';
import type { DraftCallStep } from '../../../store/features/deployments/types';
import Select from '../../../components/Select';
import { useAppDispatch, useAppSelector } from '../../../store';
import {
  removeCallStep,
  setArg,
  setCallStepField,
  setChainArgOverride,
  setGasOverride,
  setValue,
} from '../../../store/features/deployments/deployDraftSlice';
import AbiArgField, { type AbiInput } from './AbiArgField';
import AdvancedStepSection from './AdvancedStepSection';
import RawCallData from './RawCallData';
import Create2CallSummary from './Create2CallSummary';
import StepSignerSection from './StepSignerSection';
import {
  callArgumentPointerSteps,
  callTargetPointerSteps,
} from '../pointerEligibility';
import PerChainTransactionOverrides from './PerChainTransactionOverrides';
import ChainOverrideCard from './ChainOverrideCard';
import {
  callArgumentInputs,
  callFunctionOptions,
  normalizeCallArgumentKeys,
} from './callFunctionSignatures';
import { stepSignerAddressOptions } from '../signerDisplay';
import { explorerLookupOptions } from '../../../components/ExplorerLookup';
import { workflowBookSourceKey } from '../addressBookEligibility';

export function targetValue(target: CallTarget | undefined | null): string {
  return target?.kind === 'step'
    ? `step:${target.stepId}`
    : target?.kind === 'address'
      ? 'address'
      : target?.kind === 'book'
        ? `book:${target.name}`
        : '';
}

// A book target (from a loaded workflow) gets its own option so the picker
// shows it and selecting it keeps it.
export function targetOptions(
  target: CallTarget | undefined | null,
  targets: Array<{ stepId: string; label: string }>,
  allowGlobal?: boolean
): Array<{ value: string; label: string }> {
  return [
    ...(allowGlobal ? [{ value: 'global', label: 'Use global target' }] : []),
    ...targets.map((item) => ({ value: `step:${item.stepId}`, label: item.label })),
    ...(target?.kind === 'book' ? [{ value: `book:${target.name}`, label: `book: ${target.name}` }] : []),
    { value: 'address', label: 'Other address…' },
  ];
}

export function targetFromValue(value: string): CallTarget | undefined {
  if (value === 'global') return undefined;
  if (value === 'address') return { kind: 'address', address: '0x' as `0x${string}` };
  if (value.startsWith('book:')) return { kind: 'book', name: value.slice(5) };
  return { kind: 'step', stepId: value.slice(5) };
}

function TargetPicker({
  target,
  targets,
  onChange,
  allowGlobal,
}: {
  target?: CallTarget | null;
  targets: ReturnType<typeof callTargetPointerSteps>;
  onChange: (target: CallTarget | undefined) => void;
  allowGlobal?: boolean;
}) {
  const value = targetValue(target);
  return (
    <div className="grid gap-2">
      <Select
        value={value || undefined}
        requireSelection={!allowGlobal}
        placeholder={allowGlobal ? 'Use global target' : 'Choose target'}
        options={targetOptions(target, targets, allowGlobal)}
        onValueChange={(next) => onChange(targetFromValue(next))}
      />
      {target?.kind === 'address' && (
        <input
          className="input-glass"
          value={target.address === '0x' ? '' : target.address}
          placeholder="0x…"
          onChange={(event) =>
            onChange({ kind: 'address', address: event.target.value as `0x${string}` })
          }
        />
      )}
    </div>
  );
}

export default function CallStepCard({ step, artifactData, onMove }: { step: DraftCallStep; artifactData: Record<string, ArtifactData>; onMove: (delta: number) => void }) {
  const dispatch = useAppDispatch();
  const draft = useAppSelector((state) => state.deployDraft);
  const chains = useAppSelector((state) => state.chains.chains);
  const [signatureError, setSignatureError] = useState<string>();
  const targets = callTargetPointerSteps(draft, step.id);
  const argPointers = callArgumentPointerSteps(draft, step.id);
  const signerOptions = stepSignerAddressOptions(
    draft.signers,
    step.signerOverride,
    draft.chains.map((chainId) => ({
      chainId,
      label: chains.find((chain) => chain.chainId === chainId)?.name ?? String(chainId),
    }))
  );
  const addressBookProps = { selectedChainIds: draft.chains, contextualBookSourceKey: workflowBookSourceKey(draft.workflowRef), allowBookLink: true, chains };
  const explorerOptions = explorerLookupOptions(chains, draft.chains);
  const targetStepId = step.target?.kind === 'step' ? step.target.stepId : undefined;
  const targetDeploy = targetStepId ? draft.steps.find((item) => item.id === targetStepId && item.kind === 'deploy') : undefined;
  // Calls to a wrapper are encoded against the implementation interface,
  // matching core's callTargetAbi routing (e.g. UUPS upgradeToAndCall).
  const callTargetDeploy = targetDeploy?.kind === 'deploy' && targetDeploy.wraps
    ? draft.steps.find((item) => item.id === targetDeploy.wraps!.stepId && item.kind === 'deploy')
    : targetDeploy;
  // A raw initcode call carries its created contract's ABI, as in core's callTargetAbi.
  const targetCreate2 = targetStepId ? draft.steps.find((item) => item.id === targetStepId && item.kind === 'call' && item.create2) : undefined;
  const targetAbi = (callTargetDeploy?.kind === 'deploy'
      ? artifactData[callTargetDeploy.contractId]?.abi
      : targetCreate2?.kind === 'call' ? targetCreate2.create2?.abi : undefined) as Array<{ type?: string; name?: string; inputs?: AbiInput[]; stateMutability?: string }> | undefined;
  const functions = callFunctionOptions(targetAbi);
  const create2Inputs = step.create2?.inputs;
  const inputs = useMemo(
    // A create2 call's args fill its initcode inputs, not a function's.
    () => create2Inputs ?? callArgumentInputs(step.target?.kind, step.signature, targetAbi),
    [create2Inputs, step.signature, step.target?.kind, targetAbi]
  );
  useEffect(() => {
    if (step.target?.kind !== 'step') return;
    const normalized = normalizeCallArgumentKeys(
      step.args,
      step.argsPerChain,
      inputs
    );
    if (normalized)
      dispatch(setCallStepField({ id: step.id, patch: normalized }));
  }, [dispatch, inputs, step.args, step.argsPerChain, step.id, step.target?.kind]);
  const setSignature = (signature: string) => {
    try { if (signature) parseAbiItem(`function ${signature}`); setSignatureError(undefined); } catch { setSignatureError('Enter a valid Solidity function signature.'); }
    dispatch(setCallStepField({ id: step.id, patch: { signature: signature || undefined } }));
  };
  const setTargetPerChain = (chainId: number, target: CallTarget | undefined) => {
    const next = { ...(step.targetPerChain ?? {}) };
    if (target) next[String(chainId)] = target;
    else delete next[String(chainId)];
    dispatch(setCallStepField({
      id: step.id,
      patch: { targetPerChain: Object.keys(next).length ? next : undefined },
    }));
  };
  return <article className="card-milky p-4 grid gap-4"><header className="flex gap-2"><div className="flex-1"><h3 className="font-semibold">Contract call</h3><p className="text-xs text-muted">Runs in this position in every chain lane.</p></div><button type="button" className="btn btn-sm btn-secondary" aria-label="Move step up" onClick={() => onMove(-1)}>↑</button><button type="button" className="btn btn-sm btn-secondary" aria-label="Move step down" onClick={() => onMove(1)}>↓</button><button type="button" className="btn btn-sm btn-secondary" aria-label="Remove step" onClick={() => dispatch(removeCallStep(step.id))}>✕</button></header>
    {step.create2 ? <section className="grid gap-2"><span className="eyebrow">{step.create2.mode === 'create' ? 'Contract creation' : 'CREATE2 proxy deploy'}</span><p className="text-xs text-muted">Fixed initcode with the arguments below appended; the target and initcode come from the workflow.</p><Create2CallSummary create2={step.create2} showArgs={false} stepLabel={(id) => id} value={step.value} valuePerChain={step.valuePerChain} /></section> : <section className="grid gap-2"><span className="eyebrow">Target</span><TargetPicker target={step.target} targets={targets} onChange={(target) => dispatch(setCallStepField({ id: step.id, patch: { target: target ?? null } }))} />{draft.chains.length > 1 && <details className="text-xs"><summary className="text-muted cursor-pointer">Per-chain target</summary><div className="grid gap-3 mt-2">{draft.chains.map((chainId) => <ChainOverrideCard key={chainId} chainId={chainId}><TargetPicker target={step.targetPerChain?.[String(chainId)]} targets={targets} allowGlobal onChange={(target) => setTargetPerChain(chainId, target)} /></ChainOverrideCard>)}</div></details>}</section>}
    {step.create2 ? null : step.data ? <section className="grid gap-2"><div className="flex items-center gap-2"><span className="eyebrow flex-1">Raw calldata</span><button type="button" className="btn btn-sm btn-secondary" onClick={() => dispatch(setCallStepField({ id: step.id, patch: { data: undefined } }))}>Use a function instead</button></div><p className="text-xs text-muted">Sent verbatim to the target; no function signature or arguments.</p><RawCallData data={step.data} /></section> : step.target?.kind === 'step' ? <label className="grid gap-1"><span className="eyebrow">Function</span>{callTargetDeploy?.kind === 'deploy' && !artifactData[callTargetDeploy.contractId] ? <p className="flex items-center gap-2 text-sm text-muted"><Loader2 size={14} className="animate-spin" /> Loading functions…</p> : <Select value={step.signature} requireSelection placeholder="Choose a function" options={functions.map((item) => ({ value: item.signature, label: item.signature }))} onValueChange={(signature) => { const fn = functions.find((item) => item.signature === signature); dispatch(setCallStepField({ id: step.id, patch: { signature, payable: fn?.payable } })); }} />}</label> : <><label className="grid gap-1"><span className="eyebrow">Function signature</span><input className="input-glass" value={step.signature ?? ''} placeholder="transfer(address,uint256)" onChange={(event) => setSignature(event.target.value)} />{signatureError && <span className="text-xs text-err">{signatureError}</span>}</label><label className="flex gap-2 items-center"><input type="checkbox" checked={step.payable === true} onChange={(event) => dispatch(setCallStepField({ id: step.id, patch: { payable: event.target.checked } }))} />Payable</label></>}
    {inputs.length > 0 && <section className="grid gap-3"><h4 className="font-medium">Arguments</h4>{inputs.map((input, index) => { const key = input.name || `arg${index}`; const maskedChainIds = draft.chains.filter((chainId) => Object.prototype.hasOwnProperty.call(step.argsPerChain?.[String(chainId)] ?? {}, key)); return <div key={key} className="grid gap-2"><AbiArgField {...addressBookProps} input={input} fieldKey={key} value={step.args?.[key]} maskedChainIds={maskedChainIds} eligibleSteps={argPointers} signerOptions={signerOptions} explorerOptions={explorerOptions} onChange={(value) => dispatch(setArg({ stepId: step.id, key, value }))} />{draft.chains.length > 1 && <details className="text-xs"><summary className="text-muted cursor-pointer">Per-chain override</summary><div className="grid gap-3 mt-2">{draft.chains.map((chainId) => <ChainOverrideCard key={chainId} chainId={chainId}><AbiArgField {...addressBookProps} chainId={chainId} input={input} fieldKey={key} value={step.argsPerChain?.[String(chainId)]?.[key]} eligibleSteps={argPointers} signerOptions={signerOptions.filter((option) => option.chainId === chainId)} explorerOptions={explorerOptions.filter((option) => option.chainId === chainId)} onChange={(value) => dispatch(setChainArgOverride({ stepId: step.id, chainId, key, value }))} /></ChainOverrideCard>)}</div></details>}</div>; })}</section>}
    <AdvancedStepSection>{(step.payable || step.data) && <label className="grid gap-1"><span className="eyebrow">Value (native units)</span><input className="input-glass" value={step.value ?? ''} onChange={(event) => dispatch(setValue({ stepId: step.id, value: event.target.value || undefined }))} /></label>}<div className="grid grid-cols-3 gap-2">{(['gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas'] as const).map((key) => <label key={key} className="grid gap-1"><span className="eyebrow">{key}</span><input className="input-glass" value={step.gasOverrides?.[key] ?? ''} onChange={(event) => dispatch(setGasOverride({ stepId: step.id, key, value: event.target.value || undefined }))} /></label>)}</div><PerChainTransactionOverrides stepId={step.id} showValue={step.payable || Boolean(step.data)} /></AdvancedStepSection>
    <StepSignerSection stepId={step.id} />
  </article>;
}
