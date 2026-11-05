import { keccak256, size, type Hex } from 'viem';

// Raw calldata cannot be decoded without an ABI, so show what identifies it
// unambiguously: its size, its hash, and the full bytes on demand.
export default function RawCallData({ data }: { data: Hex }) {
  return (
    <div className="grid gap-1 text-sm">
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>
          <span className="text-muted">Size </span>
          <span className="mono-data">{size(data).toLocaleString()} bytes</span>
        </span>
        <span className="min-w-0">
          <span className="text-muted">keccak256 </span>
          <span className="mono-data break-all">{keccak256(data)}</span>
        </span>
      </div>
      <details className="text-xs">
        <summary className="text-muted cursor-pointer">Show calldata</summary>
        <pre className="mono-data whitespace-pre-wrap break-all max-h-64 overflow-auto mt-2">
          {data}
        </pre>
      </details>
    </div>
  );
}
