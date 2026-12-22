import crypto from 'node:crypto';
import type {
  AddressBookEntry,
  BookPointer,
  DeploymentPlan,
  RunRecord,
  WorkflowDocument,
  WorkflowPromoteData,
  WorkflowPromoteRequest,
  WorkflowPromotionTarget,
  WorkflowRequiredPlugin,
  RepoWorkflowSource,
  WorkflowSource,
  WorkflowSummary,
} from '@ignite/api';
import { AddressBookEntryNamePattern, AddressBookFileSchema, makeWorkflowDocumentSchema, stripGitUrlCredentials, WorkflowNamePattern } from '@ignite/api';
import { normalizeRepoUrl } from '@ignite/plugin-types';
import { RepoService, type PromotionSourceInspection } from '../repos/RepoService.js';
import { VersionStore, type VersionRecord } from '../repos/VersionStore.js';
import { RunStore } from '../deployments/RunStore.js';
import { PluginRegistryLoader } from '../assets/PluginRegistryLoader.js';
import { PluginManager } from '../filesystem/PluginManager.js';
import { VerificationQueue } from '../verifications/VerificationQueue.js';
import { renderArtifact } from '../deployments/artifact.js';
import { ArtifactFreezeService } from '../deployments/ArtifactFreezeService.js';
import type { FrozenInputs } from '@ignite/api';
import { AddressBookService, addressBookRelPath, resolveBookEntry, type ContextualBook } from '../addressBook/AddressBookService.js';
import { MAX_ADDRESS_BOOK_BYTES, hashAddressBookRaw, normalizeAddressBookEntries, parseAddressBook } from '../addressBook/AddressBookStore.js';
import { LocalWorkflowStore } from './LocalWorkflowStore.js';

type PreviewRequest = Extract<WorkflowPromoteRequest, { mode: 'preview' }>;
type ApplyRequest = Extract<WorkflowPromoteRequest, { mode: 'apply' }>;
type PreviewData = Extract<WorkflowPromoteData, { mode: 'preview' }>;
type ApplyData = Extract<WorkflowPromoteData, { mode: 'apply' }>;
type LegacyRepoTarget = { repoPathOrUrl: string; name: string };
type LegacyPreviewRequest = Omit<PreviewRequest, 'target'> & { target: LegacyRepoTarget };
type LegacyApplyRequest = Omit<ApplyRequest, 'target'> & { target: LegacyRepoTarget };

interface WorkflowFiles {
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, contents: string): Promise<void>;
  restoreFile(path: string, contents: string | null): Promise<void>;
}
interface PreviewSnapshot {
  target: string;
  inputKey: string;
  sources: PreviewData['sources'];
  inspections: Map<string, PromotionSourceInspection>;
  referencedEntries: PreviewData['referencedEntries'];
  targetBookHash: string;
  targetEntries: AddressBookEntry[];
}
export interface WorkflowPromotionServiceDeps {
  inspectSource: (pathOrUrl: string) => Promise<PromotionSourceInspection>;
  readTargetFile: (repo: string, file: string, profileId: string) => Promise<string | null>;
  withWorkflowWriteLock: <T>(repo: string, fn: (files: WorkflowFiles) => Promise<T>, profileId: string) => Promise<T>;
  getRun: (profileId: string, runId: string) => Promise<RunRecord | undefined>;
  getRequiredPlugin: (id: string) => Promise<WorkflowRequiredPlugin>;
  renderRunArtifact: (profileId: string, runId: string) => Promise<unknown>;
  freezeInputs: (profileId: string, plan: DeploymentPlan) => Promise<FrozenInputs>;
  validateTargetRepo: (repo: string) => Promise<boolean>;
  getVersionRecord: (url: string, commit: string) => Promise<VersionRecord | undefined>;
  contextualBook: (profileId: string, workflow?: { repoPathOrUrl: string }) => Promise<ContextualBook>;
  writeLocalBook: (profileId: string, entries: AddressBookEntry[], baseHash: string) => Promise<unknown>;
  localWorkflows: Pick<LocalWorkflowStore, 'read' | 'write'>;
}

export class WorkflowPromotionError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409 | 422 | 500, readonly code: string, message: string) { super(message); }
}

export class WorkflowPromotionService {
  private readonly deps: WorkflowPromotionServiceDeps;
  private readonly previews = new Map<string, PreviewSnapshot>();

  constructor(deps?: Partial<WorkflowPromotionServiceDeps>) {
    const repos = RepoService.getInstance();
    this.deps = {
      inspectSource: deps?.inspectSource ?? ((value) => repos.inspectPromotionSource(value)),
      readTargetFile: deps?.readTargetFile ?? (async (repo, file, profileId) => {
        const result = await repos.getFile(repo, file, profileId);
        if (result.success) return result.data.content;
        if (result.error.code === 'FILE_NOT_FOUND') return null;
        throw Object.assign(new Error(result.error.message), { code: result.error.code });
      }),
      withWorkflowWriteLock: deps?.withWorkflowWriteLock ?? ((repo, fn, profileId) => repos.withWorkflowWriteLock(repo, fn, profileId)),
      getRun: deps?.getRun ?? ((profileId, runId) => new RunStore().get(profileId, runId)),
      getRequiredPlugin: deps?.getRequiredPlugin ?? requiredPlugin,
      renderRunArtifact: deps?.renderRunArtifact ?? (async (profileId, runId) => {
        const run = await new RunStore().get(profileId, runId);
        if (!run) throw new WorkflowPromotionError(404, 'DEPLOYMENT_RUN_NOT_FOUND', `Deployment run not found: ${runId}`);
        const tasks = await VerificationQueue.getInstance().store.list(profileId, { runId });
        return renderArtifact(run, tasks);
      }),
      freezeInputs: deps?.freezeInputs ?? ((profileId, plan) => new ArtifactFreezeService().freezeInputs(profileId, plan.contracts)),
      validateTargetRepo: deps?.validateTargetRepo ?? ((repo) => repos.isExistingGitRepository(repo)),
      getVersionRecord: deps?.getVersionRecord ?? ((url, commit) => new VersionStore().get(url, commit)),
      contextualBook: deps?.contextualBook ?? ((profileId, workflow) => new AddressBookService().contextual(profileId, workflow)),
      writeLocalBook: deps?.writeLocalBook ?? ((profileId, entries, baseHash) => new AddressBookService().writeLocal(profileId, entries, baseHash)),
      localWorkflows: deps?.localWorkflows ?? new LocalWorkflowStore(),
    };
  }

  async promote(request: PreviewRequest, profileId: string): Promise<PreviewData>;
  async promote(request: ApplyRequest, profileId: string): Promise<ApplyData>;
  async promote(request: LegacyPreviewRequest, profileId: string): Promise<PreviewData>;
  async promote(request: LegacyApplyRequest, profileId: string): Promise<ApplyData>;
  async promote(request: WorkflowPromoteRequest | LegacyPreviewRequest | LegacyApplyRequest, profileId: string): Promise<WorkflowPromoteData> {
    const normalized = ('kind' in request.target ? request : { ...request, target: { kind: 'repo', ...request.target } }) as WorkflowPromoteRequest;
    this.validateTarget(normalized.target);
    return normalized.mode === 'preview' ? this.preview(normalized, profileId) : this.apply(normalized, profileId);
  }

  private async preview(request: PreviewRequest, profileId: string): Promise<PreviewData> {
    if (request.target.kind === 'repo' && !(await this.deps.validateTargetRepo(request.target.repoPathOrUrl)))
      throw new WorkflowPromotionError(422, 'PROMOTION_TARGET_INVALID', 'Promotion target must be an existing git repository');
    const { plan, run, document, sourceDocHash } = await this.resolveInput(request, profileId);
    const sources: PreviewData['sources'] = [];
    const inspections = new Map<string, PromotionSourceInspection>();
    if (document) {
      for (const source of document.sources) {
        if (source.origin === 'contract-type') sources.push({ sourceId: source.id, origin: 'contract-type', commit: source.contentHash, tagChoices: [], dirty: false });
        else sources.push({ sourceId: source.id, origin: source.repo.url, commit: source.repo.commit, tagChoices: source.repo.refKind === 'tag' && source.repo.ref ? [source.repo.ref] : [], dirty: false });
      }
    }
    for (const source of plan?.contracts ?? []) {
      if (source.origin === 'contract-type') {
        sources.push({ sourceId: source.id, origin: 'contract-type', commit: source.contentHash, tagChoices: [], dirty: false });
        continue;
      }
      if (source.pin) {
        sources.push({ sourceId: source.id, origin: source.pin.url, commit: source.pin.commit, tagChoices: source.pin.refKind === 'tag' && source.pin.ref ? [source.pin.ref] : [], dirty: false });
        continue;
      }
      try {
        const inspected = await this.deps.inspectSource(source.repoPathOrUrl);
        const normalized = { ...inspected, origin: promotionOrigin(inspected.origin), tags: [...inspected.tags].sort() };
        inspections.set(source.id, normalized);
        sources.push({ sourceId: source.id, origin: normalized.origin, commit: normalized.commit, tagChoices: normalized.tags, dirty: normalized.dirty });
      } catch (error) {
        sources.push({ sourceId: source.id, origin: '', commit: '', tagChoices: [], dirty: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    const nameCollision = request.target.kind === 'repo'
      ? (await this.deps.readTargetFile(request.target.repoPathOrUrl, workflowPath(request.target.name), profileId)) !== null
      : await this.deps.localWorkflows.read(profileId, request.target.name).then(() => true).catch((error) => {
        if (error instanceof WorkflowPromotionError || (error as { code?: string }).code === 'WORKFLOW_NOT_FOUND') return false;
        throw error;
      });
    const target = await this.targetBook(request.target, profileId);
    const referencedEntries = await this.referencedEntries({ plan, run, document }, request, profileId, target.entries);
    const previewId = crypto.randomUUID();
    this.previews.set(previewId, { target: targetKey(request.target), inputKey: inputKey(request, profileId, sourceDocHash), sources, inspections, referencedEntries, targetBookHash: target.bookHash, targetEntries: target.entries });
    while (this.previews.size > 128) this.previews.delete(this.previews.keys().next().value!);
    return { mode: 'preview', previewId, sources, referencedEntries, nameCollision };
  }

  private async apply(request: ApplyRequest, profileId: string): Promise<ApplyData> {
    const snapshot = this.previews.get(request.previewId);
    if (!snapshot || snapshot.target !== targetKey(request.target))
      throw new WorkflowPromotionError(409, 'PROMOTION_PREVIEW_STALE', 'Promotion preview is missing or no longer matches this request');
    const { plan, run, document: sourceDocument, sourceDocHash } = await this.resolveInput(request, profileId);
    if (snapshot.inputKey !== inputKey(request, profileId, sourceDocHash))
      throw new WorkflowPromotionError(409, 'PROMOTION_PREVIEW_STALE', 'Promotion preview is missing or no longer matches this request');
    const previewErrors = snapshot.sources.filter((source) => source.error);
    if (previewErrors.length) throw new WorkflowPromotionError(422, 'PROMOTION_SOURCE_INVALID', previewErrors.map((source) => `${source.sourceId}: ${source.error}`).join('; '));

    const pins = new Map<string, RepoWorkflowSource['repo']>();
    for (const source of plan?.contracts ?? []) {
      if (source.origin === 'contract-type') continue;
      if (source.pin) { pins.set(source.id, globalThis.structuredClone(source.pin)); continue; }
      const before = snapshot.inspections.get(source.id);
      if (!before) throw new WorkflowPromotionError(409, 'PROMOTION_PREVIEW_STALE', `Source ${source.id} was not resolved by the preview`);
      let current: PromotionSourceInspection;
      try { current = await this.deps.inspectSource(source.repoPathOrUrl); }
      catch { throw new WorkflowPromotionError(409, 'PROMOTION_PREVIEW_STALE', `Source ${source.id} can no longer be inspected`); }
      const currentOrigin = promotionOrigin(current.origin);
      if (currentOrigin !== before.origin || current.commit !== before.commit)
        throw new WorkflowPromotionError(409, 'PROMOTION_PREVIEW_STALE', `Source ${source.id} HEAD or origin changed since preview`);
      const tags = [...current.tags].sort();
      let ref: string | undefined;
      let refKind: 'tag' | 'branch' | undefined;
      if (tags.length === 1) { ref = tags[0]; refKind = 'tag'; }
      else if (tags.length > 1) {
        ref = request.tagChoiceBySourceId?.[source.id];
        if (!ref || !tags.includes(ref)) throw new WorkflowPromotionError(422, 'PROMOTION_TAG_CHOICE_REQUIRED', `Choose one tag for source ${source.id}`);
        refKind = 'tag';
      } else if (current.branch) { ref = current.branch; refKind = 'branch'; }
      pins.set(source.id, { url: currentOrigin, commit: current.commit, ...(ref ? { ref, refKind } : {}) });
    }

    let document: WorkflowDocument;
    try { document = sourceDocument ?? await this.buildDocument(plan!, run, pins, request.hooks, profileId); }
    catch (error) {
      if (error instanceof WorkflowPromotionError) throw error;
      throw new WorkflowPromotionError(422, 'PROMOTION_DOCUMENT_INVALID', error instanceof Error ? error.message : String(error));
    }
    const addressBook = this.applyBookChoices(snapshot.referencedEntries, request.bookChoices ?? {}, snapshot.targetEntries);
    if (addressBook.renames.size) rewriteBookPointers(document, addressBook.renames);
    try {
      document = makeWorkflowDocumentSchema({ allowFileUrls: process.env.NODE_ENV === 'development' }).parse(document);
    } catch (error) {
      throw new WorkflowPromotionError(422, 'PROMOTION_DOCUMENT_INVALID', error instanceof Error ? error.message : String(error));
    }
    const warnings = plan ? await this.localFallbackWarnings(plan, pins) : [];
    const raw = `${JSON.stringify(document, null, 2)}\n`;
    const docHash = crypto.createHash('sha256').update(raw).digest('hex');
    const uniqueAdoptions = [...new Set(request.adoptRunIds ?? [])];
    if (request.target.kind === 'local' && uniqueAdoptions.length)
      throw new WorkflowPromotionError(422, 'PROMOTION_ADOPTION_UNSUPPORTED', 'Local workflows cannot adopt deployment artifacts');
    // Resolve every adopted run against the current profile and render every
    // artifact before entering the write transaction. A bad adoption can
    // therefore never leave the workflow file applied on its own.
    const adoptedArtifacts = new Map<string, string>();
    for (const runId of uniqueAdoptions) {
      if (!(await this.deps.getRun(profileId, runId)))
        throw new WorkflowPromotionError(404, 'DEPLOYMENT_RUN_NOT_FOUND', `Deployment run not found: ${runId}`);
      const artifact = await this.deps.renderRunArtifact(profileId, runId);
      adoptedArtifacts.set(runId, `${JSON.stringify(artifact, null, 2)}\n`);
    }
    const target = request.target;
    if (target.kind === 'repo') {
      await this.deps.withWorkflowWriteLock(target.repoPathOrUrl, async (files) => {
        const existing = await files.readFile(workflowPath(target.name));
        if (existing !== null && !request.overwrite)
          throw new WorkflowPromotionError(409, 'WORKFLOW_NAME_CONFLICT', `Workflow ${target.name} already exists`);
        let priorBook: string | null = null;
        let wroteBook = false;
        let wroteWorkflow = false;
        const priorArtifacts = new Map<string, string | null>();
        const writtenArtifacts: string[] = [];
        try {
          if (addressBook.copies.length) {
            priorBook = await files.readFile(addressBookRelPath);
            const currentBook = priorBook ?? '';
            if (hashAddressBookRaw(currentBook) !== snapshot.targetBookHash) throw new WorkflowPromotionError(409, 'PROMOTION_BOOK_CONFLICT', 'Target address book changed since preview');
            const bookRaw = promotedBookRaw(currentBook, addressBook.copies);
            await files.writeFile(addressBookRelPath, bookRaw);
            wroteBook = true;
          }
          await files.writeFile(workflowPath(target.name), raw);
          wroteWorkflow = true;
          for (const runId of uniqueAdoptions) {
            const artifactPath = `ignite/deployments/${target.name}/${runId}.json`;
            priorArtifacts.set(artifactPath, await files.readFile(artifactPath));
            await files.writeFile(artifactPath, adoptedArtifacts.get(runId)!);
            writtenArtifacts.push(artifactPath);
          }
        } catch (error) {
          // Restore every file independently so one failed restore cannot
          // leave the others applied.
          const restores: Array<[string, string | null]> = [
            ...writtenArtifacts.reverse().map((path): [string, string | null] => [path, priorArtifacts.get(path) ?? null]),
            ...(wroteWorkflow ? [[workflowPath(target.name), existing] as [string, string | null]] : []),
            ...(wroteBook ? [[addressBookRelPath, priorBook] as [string, string | null]] : []),
          ];
          const failed: string[] = [];
          for (const [path, contents] of restores) {
            try { await files.restoreFile(path, contents); } catch { failed.push(path); }
          }
          // Not a 409: clients read a conflict as a stale preview and would
          // refresh it, dropping the list of files left modified.
          if (failed.length) throw new WorkflowPromotionError(500, 'PROMOTION_ROLLBACK_INCOMPLETE', `Promotion failed (${error instanceof Error ? error.message : String(error)}) and these files could not be restored: ${failed.join(', ')}`);
          throw error;
        }
      }, profileId);
    } else {
      const existing = await this.deps.localWorkflows.read(profileId, request.target.name).catch((error) => {
        if ((error as { code?: string }).code === 'WORKFLOW_NOT_FOUND') return undefined;
        throw error;
      });
      if (existing && !request.overwrite)
        throw new WorkflowPromotionError(409, 'WORKFLOW_NAME_CONFLICT', `Workflow ${request.target.name} already exists`);
      if (addressBook.copies.length) {
        const local = await this.deps.contextualBook(profileId);
        if (local.bookHash !== snapshot.targetBookHash) throw new WorkflowPromotionError(409, 'PROMOTION_BOOK_CONFLICT', 'Target address book changed since preview');
        await this.deps.writeLocalBook(profileId, mergePromotionEntries(local.file.entries, addressBook.copies), local.bookHash);
      }
      await this.deps.localWorkflows.write(profileId, target.name, document, existing?.docHash);
    }
    this.previews.delete(request.previewId);
    return { mode: 'apply', workflow: summary(request.target.name, document), docHash, ...(warnings.length ? { warnings } : {}) };
  }

  private async targetBook(target: WorkflowPromotionTarget, profileId: string): Promise<{ entries: AddressBookEntry[]; bookHash: string }> {
    if (target.kind === 'local') {
      const local = await this.deps.contextualBook(profileId);
      return { entries: local.file.entries, bookHash: local.bookHash };
    }
    const raw = (await this.deps.readTargetFile(target.repoPathOrUrl, addressBookRelPath, profileId)) ?? '';
    try {
      return { entries: raw ? parseAddressBook(raw).entries : [], bookHash: hashAddressBookRaw(raw) };
    } catch (error) {
      throw new WorkflowPromotionError(422, 'PROMOTION_TARGET_BOOK_INVALID', `Target address book is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Pointers resolve against the book the source belongs to: the bound
  // workflow's repo book for a repo-workflow draft, the profile-local book
  // otherwise. Resolving a repo draft against the local book would copy a
  // same-named local entry's address into the target repo.
  private async referencedEntries(input: { plan?: DeploymentPlan; run?: RunRecord; document?: WorkflowDocument }, request: Pick<WorkflowPromoteRequest, 'plan' | 'runId' | 'source' | 'workflow'>, profileId: string, targetEntries: AddressBookEntry[]): Promise<PreviewData['referencedEntries']> {
    if (input.run) return runPromotion(input.run).references.map((item) => promotionBookPreview({ name: item.entry, perChain: { ...item.resolutions } }, item.resolutions, item.source, item.bookHash, targetEntries, item.promotedUses));
    const plan = input.plan ?? (input.document ? { steps: input.document.steps, chains: input.document.defaultChains ?? [] } as unknown as DeploymentPlan : undefined);
    if (!plan) return [];
    const needed = bookPointerChains(plan);
    if (!needed.size) return [];
    const binding = request.workflow;
    const book = await this.deps.contextualBook(profileId, binding && !binding.local ? binding : undefined);
    return [...needed.entries()].map(([name, chainIds]) => {
      const entry = book.file.entries.find((candidate) => candidate.name === name);
      if (!entry) throw new WorkflowPromotionError(422, 'PROMOTION_BOOK_ENTRY_MISSING', `Address book entry ${name} no longer exists`);
      if (!chainIds.size) return promotionBookPreview(entry, {}, book.source, book.bookHash, targetEntries);
      const resolutions = Object.fromEntries([...chainIds].map((chainId) => {
        const address = resolveBookEntry(entry, chainId);
        if (!address) throw new WorkflowPromotionError(422, 'PROMOTION_BOOK_ENTRY_UNRESOLVED', `Address book entry ${name} is unresolved on chain ${chainId}`);
        return [String(chainId), address];
      }));
      return promotionBookPreview(entry, resolutions, book.source, book.bookHash, targetEntries);
    });
  }

  private applyBookChoices(referenced: PreviewData['referencedEntries'], choices: NonNullable<ApplyRequest['bookChoices']>, targetEntries: AddressBookEntry[]): { copies: AddressBookEntry[]; renames: Map<string, string> } {
    const copies: AddressBookEntry[] = [];
    const renames = new Map<string, string>();
    const used = new Set<string>();
    for (const item of referenced) {
      if (!item.targetEntry) {
        copies.push(item.entry);
        used.add(item.name);
        continue;
      }
      if (!item.conflict) {
        used.add(item.name);
        continue;
      }
      const choice = choices[item.name];
      if (!choice) throw new WorkflowPromotionError(422, 'PROMOTION_BOOK_CHOICE_REQUIRED', `Choose how to resolve address book entry ${item.name}`);
      if (choice.action === 'keep-repo') {
        used.add(item.name);
        continue;
      }
      if (!AddressBookEntryNamePattern.test(choice.name)) throw new WorkflowPromotionError(422, 'PROMOTION_BOOK_NAME_INVALID', `Address book entry name is invalid: ${choice.name}`);
      if (used.has(choice.name) || targetEntries.some((candidate) => candidate.name === choice.name)) throw new WorkflowPromotionError(422, 'PROMOTION_BOOK_NAME_CONFLICT', `Address book entry already exists: ${choice.name}`);
      used.add(choice.name);
      copies.push({ ...item.entry, name: choice.name });
      renames.set(item.name, choice.name);
    }
    return { copies, renames };
  }

  private async buildDocument(plan: DeploymentPlan, run: RunRecord | undefined, pins: Map<string, RepoWorkflowSource['repo']>, hooks: string[], profileId: string): Promise<WorkflowDocument> {
    const frozen = run?.inputs ?? await this.deps.freezeInputs(profileId, plan).catch(() => undefined);
    const sourceIdMap = new Map<string, string>();
    const sourceIds = new Set<string>();
    const sources: WorkflowSource[] = plan.contracts.map((source) => {
      const id = mintWorkflowSourceId(source.contractName, sourceIds);
      sourceIdMap.set(source.id, id);
      if (source.origin === 'contract-type') return {
        id, origin: 'contract-type', contractName: source.contractName,
        pluginId: source.pluginId, artifactKey: source.artifactKey,
        versionLabel: source.versionLabel, contentHash: source.contentHash,
      };
      return {
        id, repo: pins.get(source.id)!, frameworkId: source.frameworkId, sourcePath: source.sourcePath,
        contractName: source.contractName, artifactPath: source.artifactPath,
        ...(frozen?.[source.id]?.artifactHash ? { artifactHash: frozen[source.id].artifactHash } : {}),
      };
    });
    const pluginIds = new Set<string>([...sources.map((source) => source.origin === 'contract-type' ? source.pluginId : source.frameworkId), ...hooks]);
    for (const step of plan.steps)
      if (step.kind === 'deploy' && step.strategy?.kind === 'plugin') pluginIds.add(step.strategy.pluginId);
    const requiredPlugins = await Promise.all([...pluginIds].sort().map((id) => this.deps.getRequiredPlugin(id)));
    const steps = plan.steps.map((step) => {
      const copy = globalThis.structuredClone(step) as typeof step & { signerOverride?: unknown };
      delete copy.signerOverride;
      remapStepContractIds(copy, sourceIdMap);
      return copy;
    });
    const candidate = { schemaVersion: 1 as const, sources, steps, requiredPlugins, outputs: { hooks: [...hooks] } };
    return makeWorkflowDocumentSchema({ allowFileUrls: process.env.NODE_ENV === 'development' }).parse(candidate);
  }

  private async localFallbackWarnings(plan: DeploymentPlan, pins: Map<string, RepoWorkflowSource['repo']>): Promise<string[]> {
    const warnings: string[] = [];
    for (const source of plan.contracts) {
      if (source.origin === 'contract-type') continue;
      const pin = pins.get(source.id);
      if (!pin || !(await this.deps.getVersionRecord(pin.url, pin.commit))?.localFallback) continue;
      warnings.push(`The commit for ${source.contractName} is not on the remote and teammates cannot install it.`);
    }
    return warnings;
  }

  private async resolveInput(request: Pick<WorkflowPromoteRequest, 'plan' | 'runId' | 'source'>, profileId: string): Promise<{ plan?: DeploymentPlan; run?: RunRecord; document?: WorkflowDocument; sourceDocHash?: string }> {
    if (request.plan) return { plan: globalThis.structuredClone(request.plan) };
    if (request.source?.kind === 'local') {
      const source = await this.deps.localWorkflows.read(profileId, request.source.name);
      return { document: source.document, sourceDocHash: source.docHash };
    }
    if (!request.runId) throw new WorkflowPromotionError(400, 'PROMOTION_INPUT_REQUIRED', 'Exactly one of plan or runId is required');
    const run = await this.deps.getRun(profileId, request.runId);
    if (!run) throw new WorkflowPromotionError(404, 'DEPLOYMENT_RUN_NOT_FOUND', `Deployment run not found: ${request.runId}`);
    return { plan: runPromotion(run).plan, run };
  }

  private validateTarget(target: WorkflowPromotionTarget): void {
    if (!WorkflowNamePattern.test(target.name)) throw new WorkflowPromotionError(400, 'WORKFLOW_NAME_INVALID', 'Workflow name is invalid');
  }
}

async function requiredPlugin(id: string): Promise<WorkflowRequiredPlugin> {
  const config = await PluginRegistryLoader.getInstance().getPluginConfig(id).catch(() => undefined);
  if (!config) throw new WorkflowPromotionError(422, 'PROMOTION_PLUGIN_MISSING', `Required plugin is not installed: ${id}`);
  const source = config.origin === 'installed' ? await PluginManager.getInstance().getInstallSource(id) : undefined;
  return {
    id, version: config.metadata.version,
    ...(source?.kind === 'git' ? { source: { kind: 'git' as const, url: stripGitUrlCredentials(source.url), ...(source.ref ? { ref: source.ref } : {}), ...(source.track ? { track: source.track } : {}), ...(source.commit ? { commit: source.commit } : {}) } } : {}),
  };
}
function workflowPath(name: string): string { return `ignite/workflows/${name}.json`; }
function targetKey(target: WorkflowPromotionTarget): string { return target.kind === 'repo' ? `repo:${target.repoPathOrUrl}\0${target.name}` : `local:${target.name}`; }
function inputKey(request: Pick<WorkflowPromoteRequest, 'plan' | 'runId' | 'source' | 'workflow'>, profileId?: string, sourceDocHash?: string): string {
  if (request.runId) return `run:${request.runId}`;
  if (request.source) return `local:${profileId ?? ''}:${request.source.name}:${sourceDocHash ?? ''}`;
  return `plan:${crypto.createHash('sha256').update(JSON.stringify([request.plan, request.workflow ?? null])).digest('hex')}`;
}
function summary(name: string, document: WorkflowDocument): WorkflowSummary {
  return { name, valid: true, sourceCount: document.sources.length, stepCount: document.steps.length, hooks: document.outputs.hooks };
}
function promotionOrigin(origin: string): string {
  const normalized = normalizeRepoUrl(origin);
  try {
    const url = new URL(normalized);
    if (url.username || url.password) throw new Error('credentials are not allowed');
    if (url.protocol === 'https:' || (process.env.NODE_ENV === 'development' && url.protocol === 'file:')) return normalized;
  } catch (error) {
    if (error instanceof WorkflowPromotionError) throw error;
  }
  throw new WorkflowPromotionError(422, 'PROMOTION_ORIGIN_UNSUPPORTED', 'origin must be a credential-free HTTPS URL (or file:// in development)');
}

function mintWorkflowSourceId(contractName: string, used: Set<string>): string {
  const name = contractName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'contract';
  let counter = 1;
  while (used.has(`${name}-${counter}`)) counter += 1;
  const id = `${name}-${counter}`;
  used.add(id);
  return id;
}

function remapStepContractIds(step: unknown, sourceIds: Map<string, string>): void {
  if (!step || typeof step !== 'object') return;
  const record = step as Record<string, unknown>;
  if (record.kind === 'deploy' && typeof record.contractId === 'string')
    record.contractId = sourceIds.get(record.contractId) ?? record.contractId;
  remapEncodeContractIds(record, sourceIds);
}

function remapEncodeContractIds(value: unknown, sourceIds: Map<string, string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((entry) => remapEncodeContractIds(entry, sourceIds));
    return;
  }
  const record = value as Record<string, unknown>;
  const encoded = record.$encode;
  if (encoded && typeof encoded === 'object' && !Array.isArray(encoded)) {
    const encode = encoded as Record<string, unknown>;
    if (typeof encode.contractId === 'string')
      encode.contractId = sourceIds.get(encode.contractId) ?? encode.contractId;
  }
  Object.values(record).forEach((entry) => remapEncodeContractIds(entry, sourceIds));
}

function bookPointerChains(plan: DeploymentPlan): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  visitBookPointers(plan.steps, (pointer) => { if (!result.has(pointer.$book.name)) result.set(pointer.$book.name, new Set()); });
  visitBookTargets(plan.steps, (target) => { if (!result.has(target.name)) result.set(target.name, new Set()); });
  for (const chainId of plan.chains) {
    for (const step of plan.steps) {
      if (step.kind === 'call') {
        const target = step.targetPerChain?.[String(chainId)] ?? step.target;
        if (target.kind === 'book') result.get(target.name)!.add(chainId);
      }
      const values = { ...(step.args ?? {}), ...(step.argsPerChain?.[String(chainId)] ?? {}) };
      visitBookPointers(values, (pointer) => {
        const chains = result.get(pointer.$book.name) ?? new Set<number>();
        chains.add(chainId);
        result.set(pointer.$book.name, chains);
      });
    }
  }
  return result;
}

// Call targets carry book names outside args, so pointer walks miss them.
function visitBookTargets(steps: ReadonlyArray<{ kind: string; target?: unknown; targetPerChain?: Record<string, unknown> }>, visit: (target: { kind: 'book'; name: string }) => void): void {
  for (const step of steps) {
    if (step.kind !== 'call') continue;
    for (const target of [step.target, ...Object.values(step.targetPerChain ?? {})]) {
      const candidate = target as { kind?: unknown; name?: unknown } | undefined;
      if (candidate?.kind === 'book' && typeof candidate.name === 'string') visit(candidate as { kind: 'book'; name: string });
    }
  }
}

function visitBookPointers(value: unknown, visit: (pointer: BookPointer) => void): void {
  if (!value || typeof value !== 'object') return;
  if (!Array.isArray(value) && '$book' in value) {
    const pointer = value as BookPointer;
    if (pointer.$book && typeof pointer.$book.name === 'string') visit(pointer);
    return;
  }
  if (Array.isArray(value)) value.forEach((entry) => visitBookPointers(entry, visit));
  else Object.values(value as Record<string, unknown>).forEach((entry) => visitBookPointers(entry, visit));
}

function promotionBookPreview(entry: AddressBookEntry, resolutions: Record<string, `0x${string}`>, source: 'local' | 'repo', bookHash: string, targetEntries: AddressBookEntry[], promotedUses?: NonNullable<PreviewData['referencedEntries'][number]['promotedUses']>): PreviewData['referencedEntries'][number] {
  const targetEntry = targetEntries.find((candidate) => candidate.name === entry.name);
  return {
    name: entry.name,
    entry: globalThis.structuredClone(entry),
    resolutions,
    source,
    bookHash,
    ...(targetEntry ? { targetEntry: globalThis.structuredClone(targetEntry) } : {}),
    conflict: Boolean(targetEntry && !sameEntryAddresses(entry, targetEntry)),
    ...(promotedUses?.length ? { promotedUses } : {}),
  };
}

function sameEntryAddresses(left: AddressBookEntry, right: AddressBookEntry): boolean {
  const address = (value: string | undefined) => value?.toLowerCase();
  if (address(left.address) !== address(right.address)) return false;
  const keys = new Set([...Object.keys(left.perChain ?? {}), ...Object.keys(right.perChain ?? {})]);
  return [...keys].every((key) => address(left.perChain?.[key]) === address(right.perChain?.[key]));
}

// Every book write goes through the shared file schema, so promotion can
// never leave a file on disk that later reads reject (entry cap, an entry
// with neither a global nor a per-chain address).
function promotedBookRaw(currentBook: string, copies: AddressBookEntry[]): string {
  let currentEntries: AddressBookEntry[];
  try {
    currentEntries = currentBook ? parseAddressBook(currentBook).entries : [];
  } catch (error) {
    throw new WorkflowPromotionError(422, 'PROMOTION_TARGET_BOOK_INVALID', `Target address book is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  let entries: AddressBookEntry[];
  try {
    entries = normalizeAddressBookEntries(AddressBookFileSchema.parse({ schemaVersion: 1, entries: mergePromotionEntries(currentEntries, copies) }).entries);
  } catch (error) {
    if (error instanceof WorkflowPromotionError) throw error;
    throw new WorkflowPromotionError(422, 'PROMOTION_TARGET_BOOK_INVALID', `Promoted address book would be invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  const raw = `${JSON.stringify({ schemaVersion: 1, entries }, null, 2)}\n`;
  if (Buffer.byteLength(raw) > MAX_ADDRESS_BOOK_BYTES) throw new WorkflowPromotionError(422, 'PROMOTION_TARGET_BOOK_TOO_LARGE', 'Target address book would exceed 256 KiB');
  return raw;
}

function mergePromotionEntries(current: AddressBookEntry[], copies: AddressBookEntry[]): AddressBookEntry[] {
  const next = current.map((entry) => globalThis.structuredClone(entry));
  for (const copy of copies) {
    if (next.some((entry) => entry.name === copy.name)) throw new WorkflowPromotionError(422, 'PROMOTION_BOOK_NAME_CONFLICT', `Address book entry already exists: ${copy.name}`);
    next.push(globalThis.structuredClone(copy));
  }
  return next;
}

function rewriteBookPointers(document: WorkflowDocument, renames: Map<string, string>): void {
  visitBookPointers(document, (pointer) => {
    const renamed = renames.get(pointer.$book.name);
    if (renamed) pointer.$book.name = renamed;
  });
  visitBookTargets(document.steps, (target) => {
    const renamed = renames.get(target.name);
    if (renamed) target.name = renamed;
  });
}

// Book resolution records call targets under this provenance path.
const TARGET_PATH = 'target';
type Resolution = NonNullable<RunRecord['bookResolutions']>[string][number];
type PromotedUse = NonNullable<PreviewData['referencedEntries'][number]['promotedUses']>[number];
type CallStep = Extract<DeploymentPlan['steps'][number], { kind: 'call' }>;
interface RunReference { entry: string; source: 'local' | 'repo'; bookHash: string; resolutions: Record<string, `0x${string}`>; promotedUses: PromotedUse[] }

// Rebuilds the promoted plan from the plan the run was launched with
// (run.bookPlan, which still holds the $book pointers and book targets) and
// the literals the run executed (run.plan, which also carries edits made with
// "Edit and retry"). A pointer is kept on a chain only when substituting its
// recorded resolution gives exactly the value the run used there; otherwise
// that chain keeps the run's literal. The author's global/per-chain layout is
// kept and overrides are added only where a chain differs, so nothing is
// inferred from the resolved values. Referenced entries are always copied per
// chain with only the chains where a pointer survived, so a copy never
// resolves on a chain the run did not use it on.
function runPromotion(run: RunRecord): { plan: DeploymentPlan; references: RunReference[] } {
  const plan = globalThis.structuredClone(run.plan);
  if (!run.bookPlan || !run.bookResolutions) return { plan, references: [] };
  const chains = plan.chains.map(String);
  const live = new Map<string, Resolution>();
  const liveKey = (chainId: string, resolution: Resolution) => `${chainId}\0${resolution.stepId}\0${resolution.argPath}\0${resolution.entry}`;
  const resolutionsFor = (chainId: string, stepId: string) => (run.bookResolutions?.[chainId] ?? []).filter((resolution) => resolution.stepId === stepId);
  for (const step of plan.steps) {
    const submitted = run.bookPlan.steps.find((candidate) => candidate.id === step.id && candidate.kind === step.kind);
    if (!submitted) continue;
    if (step.kind === 'call') {
      const source = submitted as CallStep;
      const desired = new Map<string, CallStep['target']>();
      for (const chainId of chains) {
        const wanted = source.targetPerChain?.[chainId] ?? source.target;
        const used = step.targetPerChain?.[chainId] ?? step.target;
        const resolution = wanted.kind === 'book' ? resolutionsFor(chainId, step.id).find((candidate) => candidate.argPath === TARGET_PATH && candidate.entry === wanted.name) : undefined;
        if (resolution && used.kind === 'address' && used.address.toLowerCase() === resolution.address.toLowerCase()) {
          desired.set(chainId, wanted);
          live.set(liveKey(chainId, resolution), resolution);
        } else desired.set(chainId, used);
      }
      step.target = globalThis.structuredClone(source.target);
      const perChain: Record<string, CallStep['target']> = globalThis.structuredClone(source.targetPerChain ?? {});
      for (const chainId of chains) {
        const want = desired.get(chainId)!;
        if (!sameJson(perChain[chainId] ?? step.target, want)) perChain[chainId] = globalThis.structuredClone(want);
      }
      if (Object.keys(perChain).length) step.targetPerChain = perChain; else delete step.targetPerChain;
    }
    const keys = new Set([
      ...Object.keys(submitted.args ?? {}), ...Object.values(submitted.argsPerChain ?? {}).flatMap((values) => Object.keys(values)),
      ...Object.keys(step.args ?? {}), ...Object.values(step.argsPerChain ?? {}).flatMap((values) => Object.keys(values)),
    ]);
    const args: Record<string, unknown> = globalThis.structuredClone(submitted.args ?? {});
    const argsPerChain: Record<string, Record<string, unknown>> = globalThis.structuredClone(submitted.argsPerChain ?? {});
    for (const key of keys) for (const chainId of chains) {
      const wanted = hasOwn(submitted.argsPerChain?.[chainId], key) ? submitted.argsPerChain![chainId]![key] : submitted.args?.[key];
      const used = hasOwn(step.argsPerChain?.[chainId], key) ? step.argsPerChain![chainId]![key] : step.args?.[key];
      let desired: unknown = used;
      if (containsBookPointer(wanted)) {
        const prefix = `args.${key}`;
        const relevant = resolutionsFor(chainId, step.id).filter((resolution) => resolution.argPath === prefix || resolution.argPath.startsWith(`${prefix}.`) || resolution.argPath.startsWith(`${prefix}[`));
        const root: Record<string, unknown> = { [key]: globalThis.structuredClone(wanted) };
        for (const resolution of relevant) {
          const at = getArgumentPath(root, resolution.argPath) as Partial<BookPointer> | undefined;
          if (at && typeof at === 'object' && at.$book?.name === resolution.entry) setArgumentPath(root, resolution.argPath, resolution.address);
        }
        if (!containsBookPointer(root[key]) && sameJson(root[key], used)) {
          desired = wanted;
          for (const resolution of relevant) live.set(liveKey(chainId, resolution), resolution);
        }
      }
      const current = hasOwn(argsPerChain[chainId], key) ? argsPerChain[chainId]![key] : args[key];
      if (sameJson(current, desired)) continue;
      if (desired === undefined) delete argsPerChain[chainId]?.[key];
      else (argsPerChain[chainId] ??= {})[key] = globalThis.structuredClone(desired);
    }
    step.args = args as typeof step.args;
    if (Object.keys(argsPerChain).length) step.argsPerChain = argsPerChain as typeof step.argsPerChain; else delete step.argsPerChain;
  }

  const liveEntries = new Set([...live.values()].map((resolution) => resolution.entry));
  const dead = (value: unknown) => { let found = false; visitBookPointers(value, (pointer) => { if (!liveEntries.has(pointer.$book.name)) found = true; }); return found; };
  for (const step of plan.steps) {
    // A pointer to an entry no chain kept cannot stay: that entry is not
    // copied. Every plan chain already has its literal as an override here,
    // so only the unconsulted global value and overrides for chains outside
    // the run are dropped.
    if (step.kind === 'call') {
      const isDead = (target: CallStep['target']) => target.kind === 'book' && !liveEntries.has(target.name);
      for (const [chainId, target] of Object.entries(step.targetPerChain ?? {}))
        if (!chains.includes(chainId) && isDead(target)) delete step.targetPerChain![chainId];
      if (isDead(step.target) && step.targetPerChain?.[chains[0]!]) step.target = globalThis.structuredClone(step.targetPerChain[chains[0]!]!);
      if (step.targetPerChain && !Object.keys(step.targetPerChain).length) delete step.targetPerChain;
    }
    for (const [key, value] of Object.entries(step.args ?? {})) if (dead(value)) delete step.args![key];
    for (const [chainId, values] of Object.entries(step.argsPerChain ?? {})) {
      if (chains.includes(chainId)) continue;
      for (const [key, value] of Object.entries(values)) if (dead(value)) delete values[key];
      if (!Object.keys(values).length) delete step.argsPerChain![chainId];
    }
    if (step.argsPerChain && !Object.keys(step.argsPerChain).length) delete step.argsPerChain;
  }

  const references = new Map<string, RunReference>();
  const uses = new Map<string, PromotedUse>();
  for (const [chainId, resolutions] of Object.entries(run.bookResolutions)) for (const resolution of resolutions) {
    if (!liveEntries.has(resolution.entry)) continue;
    const reference = references.get(resolution.entry) ?? { entry: resolution.entry, source: resolution.source, bookHash: resolution.bookHash, resolutions: {}, promotedUses: [] };
    references.set(resolution.entry, reference);
    const useKey = `${resolution.stepId}\0${resolution.argPath}\0${resolution.entry}`;
    if (!uses.has(useKey)) {
      const use: PromotedUse = { stepId: resolution.stepId, argPath: resolution.argPath, chains: {} };
      uses.set(useKey, use);
      reference.promotedUses.push(use);
    }
    if (live.has(liveKey(chainId, resolution))) reference.resolutions[chainId] = resolution.address;
  }
  for (const [useKey, use] of uses) {
    const step = run.plan.steps.find((candidate) => candidate.id === use.stepId);
    for (const chainId of chains) {
      const resolution = live.get(`${chainId}\0${useKey}`);
      if (resolution) { use.chains[chainId] = { behavior: 'pointer', address: resolution.address }; continue; }
      const literal = !step ? undefined
        : use.argPath === TARGET_PATH ? (step.kind === 'call' ? literalTarget(step.targetPerChain?.[chainId] ?? step.target) : undefined)
        : getArgumentPath({ ...(step.args ?? {}), ...(step.argsPerChain?.[chainId] ?? {}) }, use.argPath);
      if (isAddress(literal)) use.chains[chainId] = { behavior: 'kept-literal', address: literal };
    }
  }
  return { plan, references: [...references.values()].filter((reference) => Object.keys(reference.resolutions).length > 0) };
}

function literalTarget(target: { kind: string; address?: string } | undefined): `0x${string}` | undefined {
  return target?.kind === 'address' && isAddress(target.address) ? target.address : undefined;
}
function hasOwn(record: Record<string, unknown> | undefined, key: string): boolean {
  return Boolean(record && Object.prototype.hasOwnProperty.call(record, key));
}
function containsBookPointer(value: unknown): boolean {
  let found = false;
  visitBookPointers(value, () => { found = true; });
  return found;
}
function sameJson(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right);
}
function canonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

type ArgumentSegment = string | number;
function argumentSegments(argPath: string): ArgumentSegment[] {
  const raw = argPath.split('.');
  const result: ArgumentSegment[] = [];
  for (const segment of raw) {
    if (segment === 'args' && result.length === 0) continue;
    if (segment === '$encode') result.push('$encode', 'args');
    else for (const match of segment.matchAll(/([^\[\]]+)|\[([0-9]+)\]/g)) result.push(match[2] === undefined ? match[1]! : Number(match[2]));
  }
  return result;
}

function setArgumentPath(root: Record<string, unknown>, argPath: string, value: unknown): void {
  const segments = argumentSegments(argPath);
  let current: Record<string, unknown> | unknown[] = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    const nextIsArray = typeof segments[index + 1] === 'number';
    const child = current[segment as keyof typeof current] as unknown;
    const usable = child && typeof child === 'object' && (nextIsArray ? Array.isArray(child) : !Array.isArray(child));
    if (!usable) current[segment as keyof typeof current] = (nextIsArray ? [] : {}) as never;
    current = current[segment as keyof typeof current] as Record<string, unknown> | unknown[];
  }
  if (segments.length) current[segments.at(-1)! as keyof typeof current] = value as never;
}

function getArgumentPath(root: Record<string, unknown>, argPath: string): unknown {
  let current: unknown = root;
  for (const segment of argumentSegments(argPath)) {
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}
function isAddress(value: unknown): value is `0x${string}` { return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value); }
