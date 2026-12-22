import { useState } from 'react';
import type { ArtifactData, ExternalResolution } from '@ignite/api';
import { useAppDispatch, useAppSelector } from '../../../store';
import { addCallStep, confirmExternalResolution, moveStep, toggleWorkflowStep, workflowDependentsForExclusion } from '../../../store/features/deployments/deployDraftSlice';
import DeployStepCard from '../components/DeployStepCard';
import WrapperStepCard from '../components/WrapperStepCard';
import CallStepCard from '../components/CallStepCard';
import ConfirmDialog from '../../../components/ConfirmDialog';
import { workflowDocumentFromDraft } from '../../../store/features/deployments/workflowDraft';
import { collectUnboundWorkflowSlots } from '../projection';
import UnboundSlotPicker, { ManualSlotPicker, unboundProducer } from '../components/UnboundSlotPicker';
import { decodeUrlEncodingForDisplay } from '../../../utils/displayText';

export default function StepsStep({ artifacts }: { artifacts: Record<string, ArtifactData> }) {
  const dispatch = useAppDispatch();
  const draft = useAppSelector((state) => state.deployDraft);
  const [pendingToggle, setPendingToggle] = useState<string>();
  const workflowDocument = draft.workflowDocument ? workflowDocumentFromDraft(draft) : undefined;
  const unbound = workflowDocument && draft.workflowRef ? collectUnboundWorkflowSlots({ document: workflowDocument, repoPathOrUrl: draft.workflowRef.repoPathOrUrl, chains: draft.chains, includedStepIds: draft.workflowIncludedStepIds ?? {}, resolutions: draft.externalResolutions }) : [];
  const unboundGroups = Object.values(Object.groupBy(unbound, (slot) => `${slot.stepId}\0${slot.path}\0${slot.sourceStepId}`));
  return <section className="grid gap-4"><div><h2 className="text-lg font-semibold">Steps</h2><p className="text-sm text-muted">Arrange deployments and calls in the order they run on every chain.</p></div>
    {draft.steps.map((step, index) => <div key={step.id} className="grid gap-3">{!draft.workflowRef && <button type="button" className="btn btn-sm btn-secondary justify-self-start" onClick={() => dispatch(addCallStep(index - 1))}>+ Add call</button>}{step.kind === 'call' && draft.workflowRef && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft.workflowIncludedStepIds?.[step.id] !== false} onChange={() => { const dependents = workflowDependentsForExclusion(draft, step.id); if (draft.workflowIncludedStepIds?.[step.id] !== false && dependents.length) setPendingToggle(step.id); else dispatch(toggleWorkflowStep(step.id)); }} /><span>Include call step <span className="mono-data">{decodeUrlEncodingForDisplay(step.id)}</span></span></label>}{step.kind === 'deploy' ? step.wraps ? <WrapperStepCard step={step} implementationAbi={artifacts[draft.steps.find((candidate) => candidate.id === step.wraps?.stepId && candidate.kind === 'deploy')?.contractId ?? '']?.abi as unknown[] | undefined} onMove={(delta) => dispatch(moveStep({ fromIndex: index, toIndex: index + delta }))} /> : <DeployStepCard step={step} data={artifacts[step.contractId]} onMove={(delta) => dispatch(moveStep({ fromIndex: index, toIndex: index + delta }))} /> : <CallStepCard step={step} artifactData={artifacts} onMove={(delta) => dispatch(moveStep({ fromIndex: index, toIndex: index + delta }))} />}</div>)}
    {!draft.workflowRef && <button type="button" className="btn btn-secondary justify-self-start" onClick={() => dispatch(addCallStep(draft.steps.length - 1))}>+ Add call</button>}
    {draft.workflowRef && unboundGroups.length > 0 && <div className="grid gap-3"><h3 className="font-semibold">Unresolved per-chain pointers</h3>{unboundGroups.map((slots) => {
      if (!slots?.length || !workflowDocument) return null;
      const producer = unboundProducer(workflowDocument, slots[0].sourceStepId);
      const key = `${slots[0].stepId}-${slots[0].path}`;
      const onConfirm = (resolution: ExternalResolution) => dispatch(confirmExternalResolution(resolution));
      if (producer?.kind === 'manual') return <ManualSlotPicker key={key} slots={slots} onConfirm={onConfirm} />;
      return producer ? <UnboundSlotPicker key={key} repoPathOrUrl={draft.workflowRef!.repoPathOrUrl} workflowName={draft.workflowRef!.name} slots={slots} source={producer.source} onConfirm={onConfirm} /> : null;
    })}</div>}
    <ConfirmDialog open={Boolean(pendingToggle)} onOpenChange={(open) => { if (!open) setPendingToggle(undefined); }} title="Exclude a depended-on step?" description={pendingToggle ? `These steps depend on it: ${workflowDependentsForExclusion(draft, pendingToggle).map(decodeUrlEncodingForDisplay).join(', ')}.` : ''} confirmText="Exclude step" variant="warning" onConfirm={() => { if (pendingToggle) dispatch(toggleWorkflowStep(pendingToggle)); }} />
  </section>;
}
