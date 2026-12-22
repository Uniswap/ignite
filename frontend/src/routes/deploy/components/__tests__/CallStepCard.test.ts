// @ts-expect-error Vitest is supplied by the repository test command via npx.
import { describe, expect, it } from 'vitest';
import { targetFromValue, targetOptions, targetValue } from '../CallStepCard';

describe('call target picker', () => {
  it('shows a loaded book target as a selectable option that keeps it', () => {
    const target = { kind: 'book' as const, name: 'safe' };
    const value = targetValue(target);
    expect(value).toBe('book:safe');
    expect(targetOptions(target, [{ stepId: 'deploy', label: 'Deploy' }])).toContainEqual({ value, label: 'book: safe' });
    expect(targetFromValue(value)).toEqual(target);
  });

  it('offers no book option for other targets', () => {
    const options = targetOptions({ kind: 'step', stepId: 'deploy' }, [{ stepId: 'deploy', label: 'Deploy' }], true);
    expect(options.map((option) => option.value)).toEqual(['global', 'step:deploy', 'address']);
    expect(targetFromValue('global')).toBeUndefined();
    expect(targetFromValue('step:deploy')).toEqual({ kind: 'step', stepId: 'deploy' });
  });
});
