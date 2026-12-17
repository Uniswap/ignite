import { useEffect, useMemo, useState } from 'react';
import { getAddress, isAddress } from 'viem';
import type {
  Create3SaltProtection,
  Hex32,
  MineCreate3SaltResult,
} from '@ignite/api';
import { apiClient } from '../../../store/api/client';
import { useAppDispatch, useAppSelector } from '../../../store';
import { jobStarted, selectJob } from '../../../store/features/jobs/jobsSlice';
import { wsSend } from '../../../store/middleware/websocket';
import {
  setCreate3Options,
  setSalt,
  setSaltPerChain,
} from '../../../store/features/deployments/deployDraftSlice';
import type { DraftDeployExtras } from '../../../store/features/deployments/types';
import { apiErrorMessage } from './StrategySection';
import {
  create3SaltIssue,
  create3SaltWarning,
  estimateMiningSeconds,
  formatDuration,
  saltmillCommand,
} from '../create3Salt';

type Create3Strategy = Extract<
  DraftDeployExtras['strategy'],
  { kind: 'create3' }
>;

const PROTECTIONS: Array<{ value: Create3SaltProtection; label: string }> = [
  {
    value: 'sender',
    label: 'Only my signer can deploy, same address on every chain',
  },
  {
    value: 'sender-chain',
    label: 'Only my signer can deploy, address bound to one chain',
  },
  { value: 'open', label: 'Anyone can deploy, same address on every chain' },
  {
    value: 'open-chain',
    label: 'Anyone can deploy, address bound to one chain',
  },
];
// The plugin stops saltmill after this long, under core's plugin exec timeout.
const MINING_TIME_LIMIT_SECONDS = 14 * 60;
const ESTIMATE_LENGTHS = [4, 6, 8, 10];
// Mining jobs whose outcome this session already applied or reported, so a
// remount does not apply a finished job twice.
const handledJobs = new Set<string>();

export default function Create3SaltSection({
  stepId,
  strategy,
  signer,
  chainIds,
  predicted,
}: {
  stepId: string;
  strategy: Create3Strategy;
  signer?: string;
  chainIds: number[];
  predicted: Array<[string, { predictedAddress: string }]>;
}) {
  const dispatch = useAppDispatch();
  const source = strategy.saltSource ?? 'own';
  const protection = strategy.protection ?? 'sender';
  const prefix = (strategy.prefix ?? '').replace(/^0x/i, '');
  const chainBound =
    protection === 'sender-chain' || protection === 'open-chain';
  const needsSigner = protection === 'sender' || protection === 'sender-chain';
  const [chainChoice, setChainChoice] = useState<number>();
  const mineChain =
    chainChoice !== undefined && chainIds.includes(chainChoice)
      ? chainChoice
      : chainIds[0];
  const [rate, setRate] = useState<number>();
  const [rateError, setRateError] = useState<string>();
  const [startedJobId, setStartedJobId] = useState<string>();
  const [mineError, setMineError] = useState<string>();
  // Core runs one mining job at a time; reattach to this step's job after
  // navigating away, including one that finished in the meantime.
  const knownJobId = useAppSelector(
    (state) =>
      Object.values(state.jobs.byId)
        .filter(
          (item) =>
            item.type === 'create3.mine' &&
            (item.params as { stepId?: unknown }).stepId === stepId &&
            item.state !== 'cancelled' &&
            !handledJobs.has(item.id)
        )
        .at(-1)?.id
  );
  const jobId = startedJobId ?? knownJobId;
  // Another step's job holding the miner: shown so it can be cancelled, never
  // applied here.
  const [busyJobId, setBusyJobId] = useState<string>();
  const busyJob = useAppSelector((state) =>
    busyJobId ? selectJob(state, busyJobId) : undefined
  );
  const busyRunning =
    busyJob?.state === 'queued' || busyJob?.state === 'running';
  const job = useAppSelector((state) =>
    jobId ? selectJob(state, jobId) : undefined
  );
  const update = (
    options: Parameters<typeof setCreate3Options>[0]['options']
  ) => dispatch(setCreate3Options({ stepId, options }));

  const anyMining = useAppSelector((state) =>
    Object.values(state.jobs.byId).some(
      (item) =>
        item.type === 'create3.mine' &&
        (item.state === 'queued' || item.state === 'running')
    )
  );
  useEffect(() => {
    // Measuring while the miner holds the cores would read low; core refuses,
    // and this retries once mining ends.
    if (source !== 'mine' || rate !== undefined || anyMining) return;
    setRateError(undefined);
    let live = true;
    apiClient
      .request('benchmarkCreate3Salt', {})
      .then((response) => {
        if (!live) return;
        if ('data' in response) setRate(response.data.saltsPerSecond);
        else setRateError(response.message);
      })
      .catch((reason) => live && setRateError(apiErrorMessage(reason)));
    return () => {
      live = false;
    };
  }, [source, rate, anyMining]);

  const jobState = job?.state;
  useEffect(() => {
    if (!jobId || (jobState !== 'succeeded' && jobState !== 'failed')) return;
    if (handledJobs.has(jobId)) return;
    let live = true;
    // Terminal state frames carry neither result nor error; fetch the record.
    apiClient
      .request('getJob', { params: { jobId } })
      .then((response) => {
        if (!live) return;
        if (!('data' in response)) throw new Error(response.message);
        handledJobs.add(jobId);
        const record = response.data.job;
        if (record.state === 'failed')
          throw new Error(record.error?.message ?? 'Mining failed');
        const { result, params } = record as unknown as {
          result?: MineCreate3SaltResult;
          params: {
            stepId?: string;
            prefix?: string;
            protection?: string;
            chainId?: number;
          };
        };
        if (params.stepId !== stepId) return;
        if (source !== 'mine')
          throw new Error(
            'Mining finished after switching to your own salt; it was not applied'
          );
        if (!result?.salt) throw new Error('Mining finished without a salt');
        if (params.prefix !== prefix || params.protection !== protection)
          throw new Error(
            'The prefix or protection changed while mining; mine again'
          );
        const salt = result.salt as Hex32;
        const chainBoundJob =
          params.protection === 'sender-chain' ||
          params.protection === 'open-chain';
        if (chainBoundJob)
          dispatch(setSaltPerChain({ stepId, chainId: params.chainId!, salt }));
        // The plan needs a global salt; a chain-bound one doubles as it when
        // there is a single chain or nothing else set yet.
        if (!chainBoundJob || chainIds.length === 1 || !strategy.salt)
          dispatch(setSalt({ stepId, salt }));
        setStartedJobId(undefined);
      })
      .catch((reason) => live && setMineError(apiErrorMessage(reason)));
    return () => {
      live = false;
    };
  }, [
    chainIds.length,
    dispatch,
    jobId,
    jobState,
    prefix,
    protection,
    source,
    stepId,
    strategy.salt,
  ]);
  useEffect(() => {
    if (jobId && jobState === 'cancelled') handledJobs.add(jobId);
  }, [jobId, jobState]);

  const issue = useMemo(
    () => (strategy.salt ? create3SaltIssue(strategy.salt, signer) : undefined),
    [strategy.salt, signer]
  );
  const prefixValid = /^[0-9a-fA-F]{1,40}$/.test(prefix);
  // Past the time limit most runs end without a hit, so mining is offered
  // only while the expected time fits; longer prefixes go to native saltmill.
  const tooLong =
    prefixValid &&
    rate !== undefined &&
    estimateMiningSeconds(prefix.length, rate) > MINING_TIME_LIMIT_SECONDS;
  const running = job?.state === 'queued' || job?.state === 'running';
  const progress = job?.logTail
    .filter((line) => line.includes('salts tried'))
    .at(-1);
  const command = saltmillCommand({
    prefix: prefix || '00000000',
    protection,
    caller: signer,
    chainId: mineChain,
  });
  const signerMissing = needsSigner && !(signer && isAddress(signer));

  const mine = async () => {
    setMineError(undefined);
    try {
      const response = await apiClient.request('mineCreate3Salt', {
        body: {
          stepId,
          prefix,
          protection,
          ...(needsSigner && signer ? { caller: getAddress(signer) } : {}),
          chainId: mineChain!,
        },
      });
      if (!('data' in response)) {
        // Another step's job holds the miner; follow it so it can be cancelled.
        const busy = (response.details as { jobId?: unknown } | undefined)
          ?.jobId;
        if (typeof busy === 'string') {
          dispatch(wsSend({ type: 'subscribe', jobId: busy }));
          setBusyJobId(busy);
        }
        throw new Error(response.message);
      }
      dispatch(
        jobStarted({
          jobId: response.data.jobId,
          type: 'create3.mine',
          params: { stepId, prefix, protection, chainId: mineChain },
        })
      );
      dispatch(wsSend({ type: 'subscribe', jobId: response.data.jobId }));
      setStartedJobId(response.data.jobId);
    } catch (reason) {
      setMineError(apiErrorMessage(reason));
    }
  };
  const cancel = (id: string | undefined) => {
    if (id)
      void apiClient
        .request('cancelJob', { params: { jobId: id } })
        .catch(() => undefined);
  };

  return (
    <div className="grid gap-3">
      <div
        className="flex gap-4 text-sm"
        role="radiogroup"
        aria-label="Salt source"
      >
        <label className="flex gap-2 items-center">
          <input
            type="radio"
            checked={source === 'own'}
            onChange={() => update({ saltSource: 'own' })}
          />
          Provide my own salt
        </label>
        <label className="flex gap-2 items-center">
          <input
            type="radio"
            checked={source === 'mine'}
            onChange={() => update({ saltSource: 'mine' })}
          />
          Let Ignite mine it
        </label>
      </div>
      <label className="grid gap-1">
        <span className="eyebrow">Salt protection</span>
        <select
          className="input-glass"
          value={protection}
          onChange={(event) =>
            update({ protection: event.target.value as Create3SaltProtection })
          }
        >
          {PROTECTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {(protection === 'open' || protection === 'open-chain') && (
          <span className="text-xs text-warn">
            Anyone who sees this salt can deploy different code to the address
            first.
          </span>
        )}
      </label>
      <label className="grid gap-1">
        <span className="eyebrow">Address prefix</span>
        <input
          className="input-glass mono-data"
          value={strategy.prefix ?? ''}
          placeholder="00000000"
          onChange={(event) => update({ prefix: event.target.value.trim() })}
        />
        {prefix && !prefixValid && (
          <span className="text-xs text-err">Use 1 to 40 hex characters.</span>
        )}
      </label>
      {source === 'own' && (
        <>
          <label className="grid gap-1">
            <span className="eyebrow">Salt</span>
            <input
              className="input-glass mono-data"
              value={strategy.salt ?? ''}
              placeholder="0x… (32 bytes)"
              onChange={(event) =>
                dispatch(
                  setSalt({
                    stepId,
                    salt: (event.target.value || undefined) as
                      | Hex32
                      | undefined,
                  })
                )
              }
            />
          </label>
          <div className="card-milky p-3 grid gap-2 text-xs">
            <span>
              Mining natively with saltmill uses every CPU core, and the GPU on
              macOS, so it is much faster than mining in Ignite. Install it with{' '}
              <code className="mono-data">cargo install saltmill</code>, then
              run:
            </span>
            <code className="mono-data break-all select-all">{command}</code>
            {signerMissing && (
              <span className="text-warn">
                Pick a signer first: a signer-only salt starts with the signer
                address.
              </span>
            )}
          </div>
        </>
      )}
      {source === 'mine' && (
        <div className="grid gap-2 text-xs">
          <span className="text-warn">
            The longer the prefix, the longer it takes to mine: each extra hex
            character multiplies the expected time by 16.
          </span>
          {rate !== undefined ? (
            <ul className="grid gap-1">
              {[
                ...new Set([
                  ...ESTIMATE_LENGTHS,
                  ...(prefixValid ? [prefix.length] : []),
                ]),
              ]
                .sort((a, b) => a - b)
                .map((length) => (
                  <li
                    key={length}
                    className={
                      length === prefix.length ? 'font-medium' : 'text-muted'
                    }
                  >
                    {length} hex characters: about{' '}
                    {formatDuration(estimateMiningSeconds(length, rate))}
                  </li>
                ))}
              <li className="text-muted">
                Measured in Ignite at {(rate / 1e6).toFixed(1)}M salts per
                second.
              </li>
            </ul>
          ) : (
            <span className="text-muted">
              {rateError
                ? `Could not measure the mining rate: ${rateError}`
                : 'Measuring the mining rate…'}
            </span>
          )}
          <span className="text-muted">
            Ignite stops mining after {MINING_TIME_LIMIT_SECONDS / 60} minutes.
          </span>
          {tooLong && !running && (
            <span className="text-warn">
              This prefix is expected to take longer than that here. Mine it
              natively with saltmill, which uses every CPU core and the GPU on
              macOS, then provide the salt:{' '}
              <code className="mono-data break-all select-all">{command}</code>
            </span>
          )}
          <div className="flex gap-2 items-center">
            {running ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => cancel(jobId)}
              >
                Cancel mining
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={
                  !prefixValid ||
                  signerMissing ||
                  mineChain === undefined ||
                  tooLong
                }
                onClick={() => void mine()}
              >
                Mine salt
              </button>
            )}
            {running && (
              <span className="text-muted">
                {progress ?? 'Starting the miner…'}
              </span>
            )}
            {job?.state === 'cancelled' && (
              <span className="text-muted">Mining cancelled.</span>
            )}
          </div>
          {signerMissing && (
            <span className="text-warn">
              Pick a signer first: a signer-only salt starts with the signer
              address.
            </span>
          )}
          {mineChain === undefined && (
            <span className="text-warn">Select a chain to mine for.</span>
          )}
          {chainBound && chainIds.length > 1 && (
            <label className="flex gap-2 items-center">
              A chain-bound salt only works on one chain. Mine for chain
              <select
                className="input-glass"
                value={mineChain}
                onChange={(event) => setChainChoice(Number(event.target.value))}
              >
                {chainIds.map((chainId) => (
                  <option key={chainId} value={chainId}>
                    {chainId}
                  </option>
                ))}
              </select>
              then repeat for each chain.
            </label>
          )}
          {mineError && <span className="text-err">{mineError}</span>}
          {busyRunning && !running && (
            <span className="flex gap-2 items-center">
              Another step is mining a salt.
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => cancel(busyJobId)}
              >
                Cancel that job
              </button>
            </span>
          )}
          {strategy.salt && (
            <span className="mono-data break-all">Salt: {strategy.salt}</span>
          )}
          {Object.entries(strategy.saltPerChain ?? {}).map(
            ([chainId, salt]) => (
              <span key={chainId} className="mono-data break-all">
                Chain {chainId} salt: {salt}
              </span>
            )
          )}
        </div>
      )}
      {issue && <span className="text-xs text-err">{issue}</span>}
      {[strategy.salt, ...Object.values(strategy.saltPerChain ?? {})]
        .flatMap((salt) => (salt ? [create3SaltWarning(salt)] : []))
        .filter(
          (warning, index, all) => warning && all.indexOf(warning) === index
        )
        .map((warning) => (
          <span key={warning} className="text-xs text-warn">
            {warning}
          </span>
        ))}
      {prefixValid &&
        predicted
          .filter(
            ([, entry]) =>
              !entry.predictedAddress
                .slice(2)
                .toLowerCase()
                .startsWith(prefix.toLowerCase())
          )
          .map(([chainId, entry]) => (
            <span key={chainId} className="text-xs text-warn">
              Chain {chainId}: {entry.predictedAddress} does not start with 0x
              {prefix}.
            </span>
          ))}
    </div>
  );
}
