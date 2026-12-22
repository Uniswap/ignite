// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import type { PointerSuggestion, WorkflowDocument } from '@ignite/api';
import { manualResolution, suggestionResolution, unboundProducer } from '../UnboundSlotPicker';

describe('UnboundSlotPicker confirmations', () => {
  it('records suggestion provenance from the selected candidate', () => {
    const suggestion: PointerSuggestion = { address: '0x1111111111111111111111111111111111111111', match: 'artifact-hash', versionLabel: 'v1', sources: [{ kind: 'artifact', runId: 'run-1', at: 'now' }] };
    expect(suggestionResolution('call', '/target', 1, suggestion)).toEqual({ stepId: 'call', path: '/target', chainId: 1, address: suggestion.address, source: 'suggestion', via: { kind: 'artifact', runId: 'run-1' } });
  });

  it('accepts only validated manual addresses', () => {
    expect(manualResolution('call', '/target', 1, 'not-an-address')).toBeUndefined();
    expect(manualResolution('call', '/target', 1, '0x2222222222222222222222222222222222222222')).toMatchObject({ source: 'manual', address: '0x2222222222222222222222222222222222222222' });
  });

  // Excluding a raw initcode step that later steps point at must still leave
  // a way to resolve those pointers, or the wizard cannot move on.
  it('asks for a manual address when the excluded producer is a raw initcode step', () => {
    const source = { id: 'src', repo: { url: 'https://example.com/repo', commit: 'a'.repeat(40) }, frameworkId: 'foundry', sourcePath: 'src/C.sol', contractName: 'C', artifactPath: 'out/C.json' };
    const document = {
      schemaVersion: 1, sources: [source], requiredPlugins: [], outputs: { hooks: [] },
      steps: [
        { id: 'deploy', kind: 'deploy', contractId: 'src' },
        { id: 'factory', kind: 'call', target: { kind: 'address', address: '0x4e59b44847b379578588920cA78FbF26c0B4956C' }, create2: { salt: `0x${'0'.repeat(64)}`, initcode: '0x6000' } },
        { id: 'plain', kind: 'call', target: { kind: 'address', address: '0x2222222222222222222222222222222222222222' }, signature: 'ping()' },
      ],
    } as unknown as WorkflowDocument;
    expect(unboundProducer(document, 'deploy')).toEqual({ kind: 'source', source });
    expect(unboundProducer(document, 'factory')).toEqual({ kind: 'manual' });
    expect(unboundProducer(document, 'plain')).toBeUndefined();
    expect(unboundProducer(document, 'missing')).toBeUndefined();
  });
});
