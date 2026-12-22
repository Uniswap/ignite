import type { ArgValues, Create2CallData } from '@ignite/api';
import { callValueDisplay, create2ArgDisplay, create2CallFacts } from './create2CallFacts';

// Read-only summary of a create2 call: the initcode is fixed bytes, so it is
// identified by size and hash rather than decoded.
export default function Create2CallSummary({
  create2,
  args,
  argsPerChain,
  stepLabel,
  showArgs = true,
  value,
  valuePerChain,
}: {
  create2: Create2CallData;
  args?: ArgValues;
  argsPerChain?: Record<string, Partial<ArgValues>>;
  stepLabel: (stepId: string) => string;
  showArgs?: boolean;
  value?: string;
  valuePerChain?: Record<string, string>;
}) {
  const facts = create2CallFacts(create2);
  const inputs = create2.inputs ?? [];
  return (
    <div className="grid gap-1 text-sm">
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>
          <span className="text-muted">Mode </span>
          <span className="mono-data">
            {facts.mode === 'create' ? 'CREATE (nonce address)' : 'CREATE2 proxy'}
          </span>
        </span>
        {facts.salt && (
          <span className="min-w-0">
            <span className="text-muted">Salt </span>
            <span className="mono-data break-all">{facts.salt}</span>
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>
          <span className="text-muted">Initcode </span>
          <span className="mono-data">{facts.initcodeBytes.toLocaleString()} bytes</span>
        </span>
        <span className="min-w-0">
          <span className="text-muted">keccak256 </span>
          <span className="mono-data break-all">{facts.initcodeHash}</span>
        </span>
      </div>
      <CallValueLine value={value} valuePerChain={valuePerChain} />
      {showArgs && inputs.length > 0 && (
        <div className="grid gap-1">
          {inputs.map((input) => (
            <div key={input.name} className="flex flex-wrap gap-x-2 min-w-0">
              <span className="text-muted">
                {input.name} <span className="mono-data">{input.type}</span>
              </span>
              <span className="mono-data break-all">
                {create2ArgDisplay(args?.[input.name], stepLabel)}
              </span>
              {Object.entries(argsPerChain ?? {}).flatMap(([chainId, values]) =>
                values && Object.prototype.hasOwnProperty.call(values, input.name)
                  ? [
                      <span key={chainId} className="chip">
                        chain {chainId}: {create2ArgDisplay(values[input.name], stepLabel)}
                      </span>,
                    ]
                  : []
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The native value a raw step sends, global and per chain; nothing when zero. */
export function CallValueLine({ value, valuePerChain }: { value?: string; valuePerChain?: Record<string, string> }) {
  const display = callValueDisplay(value, valuePerChain);
  if (!display.global && !display.perChain.length) return null;
  return (
    <div className="flex flex-wrap gap-x-2 gap-y-1 min-w-0 text-sm">
      <span className="text-muted">Sends value</span>
      {display.global && <span className="mono-data break-all">{display.global}</span>}
      {display.perChain.map((entry) => (
        <span key={entry.chainId} className="chip">chain {entry.chainId}: {entry.display}</span>
      ))}
    </div>
  );
}
