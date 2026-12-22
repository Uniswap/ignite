// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, create } from 'react-test-renderer';
import ArtifactBrowser from '../ArtifactBrowser';
import {
  deployDraftInitialState,
  deployDraftReducer,
} from '../../../../../store/features/deployments/deployDraftSlice';
import { repositoriesReducer } from '../../../../../store/features/repositories/repositoriesSlice';
import { pluginsReducer } from '../../../../../store/features/plugins/pluginsSlice';
import { workflowsReducer } from '../../../../../store/features/workflows/workflowsSlice';
import type { DeployDraftState } from '../../../../../store/features/deployments/types';

const repoPath = '/workspace/contracts';

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname}</span>;
}

function renderBrowser(deployDraft: DeployDraftState) {
  const store = configureStore({
    reducer: { deployDraft: deployDraftReducer, repositories: repositoriesReducer, workflows: workflowsReducer, plugins: pluginsReducer },
    preloadedState: { deployDraft },
  });
  let tree!: ReturnType<typeof create>;
  act(() => {
    tree = create(
      <Provider store={store}>
        <MemoryRouter initialEntries={[`/repositories/${encodeURIComponent(repoPath)}`]}>
          <Routes>
            <Route
              path="/repositories/:repoPath"
              element={
                <ArtifactBrowser
                  frameworkId="foundry"
                  // A pinned version renders Add to workflow without a tooltip.
                  pin={{ url: 'https://example.test/contracts.git', commit: 'a'.repeat(40) }}
                  artifacts={[{ contractName: 'Counter', sourcePath: 'Counter.sol', artifactPath: 'out/Counter.json' }]}
                />
              }
            />
            <Route path="/deploy" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      </Provider>
    );
  });
  return { store, tree };
}

const buttonText = (tree: ReturnType<typeof create>) =>
  tree.root
    .findAllByType('button')
    .map((button) => [button.props.children].flat(Infinity).filter((c) => typeof c === 'string').join('').trim())
    .filter((text) => /deploy|deployment/i.test(text));

describe('ArtifactBrowser with a calls-only workflow draft open', () => {
  // An ownership handover draft has call steps but no contracts. It is still an
  // open draft, so the repo page must offer additions to it rather than a
  // fresh "Deploy selected" session.
  it('offers adding to the open draft instead of starting a new one', () => {
    const callsOnly = {
      ...deployDraftInitialState,
      workflowRef: { repoPathOrUrl: '/workspace', name: 'handover', docHash: 'c'.repeat(64) },
      steps: [{ id: 'transfer', kind: 'call' }],
    } as unknown as DeployDraftState;
    const { store, tree } = renderBrowser(callsOnly);

    act(() => {
      tree.root.findByProps({ 'aria-label': 'Select Counter' }).props.onChange({ target: { checked: true } });
    });
    expect(buttonText(tree)).toContain('Add 1 to deployment');
    expect(buttonText(tree).some((text) => text.startsWith('Deploy selected'))).toBe(false);

    act(() => {
      tree.root.findAllByType('button').find((b) => b.props.className?.includes('btn-primary'))!.props.onClick();
    });
    const draft = store.getState().deployDraft;
    expect(draft.contracts.map((c) => c.contractName)).toEqual(['Counter']);
    expect(draft.steps.some((s) => s.id === 'transfer')).toBe(true);
    // Adding to an open draft stays on the repo page.
    expect(tree.root.findAllByProps({ 'data-testid': 'location' })).toHaveLength(0);
  });

  it('still starts a new deployment when no draft is open', () => {
    const { tree } = renderBrowser(deployDraftInitialState);
    act(() => {
      tree.root.findByProps({ 'aria-label': 'Select Counter' }).props.onChange({ target: { checked: true } });
    });
    expect(buttonText(tree)).toContain('Deploy selected (1)');
  });
});
