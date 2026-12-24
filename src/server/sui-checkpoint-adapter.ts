/**
 * Typed adapter from Sui gRPC checkpoint subscription frames to the inbound
 * helpers in `sui-inbound.ts`.
 *
 * This module does not open sockets or run a background loop. Callers that
 * already hold a request-scoped stream (or a test fixture) feed frames in;
 * `extractInboundToUltron` stays the single decoder for ultron credits.
 *
 * Durable Object alarms remain the production watcher. A long-lived
 * SubscribeCheckpoints loop inside a Worker/DO is intentionally not started
 * here: isolates can freeze, and a dropped stream would silently miss credits.
 */

import { extractInboundToUltron, type SuiInboundActivity } from './sui-inbound.js';

export interface GrpcTimestampLike {
  seconds?: bigint | number | string;
  nanos?: number;
}

export interface GrpcBalanceChangeLike {
  owner?: unknown;
  coinType?: string;
  amount?: string | number;
}

export interface GrpcExecutedTransactionLike {
  digest?: string;
  timestamp?: GrpcTimestampLike;
  timestampMs?: number | string;
  sender?: string;
  transaction?: { sender?: string };
  balanceChanges?: GrpcBalanceChangeLike[];
}

export interface GrpcCheckpointLike {
  sequenceNumber?: bigint | number | string;
  digest?: string;
  transactions?: GrpcExecutedTransactionLike[];
}

export interface SubscribeCheckpointsFrameLike {
  cursor?: bigint | number | string;
  checkpoint?: GrpcCheckpointLike;
}

export interface InboundCheckpointPayload {
  transactions: Array<{
    digest: string;
    timestampMs: number;
    sender: string;
    balanceChanges: Array<{
      owner: { AddressOwner: string } | unknown;
      coinType: string;
      amount: string;
    }>;
  }>;
}

function ownerAddress(owner: unknown): string | null {
  if (!owner) return null;
  if (typeof owner === 'string') return owner;
  if (typeof owner === 'object') {
    const o = owner as Record<string, unknown>;
    if (typeof o.address === 'string') return o.address;
    if (typeof o.AddressOwner === 'string') return o.AddressOwner;
  }
  return null;
}

function timestampMsOf(tx: GrpcExecutedTransactionLike): number {
  if (typeof tx.timestampMs === 'number') return tx.timestampMs;
  if (typeof tx.timestampMs === 'string') return Number(tx.timestampMs) || 0;
  const seconds = tx.timestamp?.seconds;
  if (seconds === undefined) return 0;
  const sec = typeof seconds === 'bigint' ? Number(seconds) : Number(seconds);
  const nanos = tx.timestamp?.nanos ?? 0;
  return sec * 1000 + Math.floor(nanos / 1_000_000);
}

/**
 * Convert one SubscribeCheckpoints response into the loose checkpoint shape
 * `extractInboundToUltron` already understands. Progress-only frames (no
 * checkpoint) become `{ transactions: [] }`.
 */
export function checkpointFrameToInboundPayload(
  frame: SubscribeCheckpointsFrameLike,
): InboundCheckpointPayload {
  const txs = frame.checkpoint?.transactions ?? [];
  return {
    transactions: txs.map((tx) => ({
      digest: typeof tx.digest === 'string' ? tx.digest : '',
      timestampMs: timestampMsOf(tx),
      sender: tx.transaction?.sender ?? tx.sender ?? '',
      balanceChanges: (tx.balanceChanges ?? []).map((ch) => {
        const addr = ownerAddress(ch.owner);
        return {
          owner: addr ? { AddressOwner: addr } : ch.owner,
          coinType: typeof ch.coinType === 'string' ? ch.coinType : '',
          amount: String(ch.amount ?? '0'),
        };
      }),
    })),
  };
}

/** Decode ultron inbound credits from a sequence of checkpoint frames. */
export async function collectInboundFromCheckpointFrames(
  frames: AsyncIterable<SubscribeCheckpointsFrameLike> | Iterable<SubscribeCheckpointsFrameLike>,
): Promise<SuiInboundActivity[]> {
  const out: SuiInboundActivity[] = [];
  for await (const frame of frames as AsyncIterable<SubscribeCheckpointsFrameLike>) {
    out.push(...extractInboundToUltron(checkpointFrameToInboundPayload(frame)));
  }
  return out;
}

/**
 * Request-scoped SubscribeCheckpoints helper. The caller owns the abort
 * signal and consumes the async iterable; nothing is scheduled in the
 * background.
 */
export async function* iterateCheckpointFrames(
  client: {
    subscriptionService: {
      subscribeCheckpoints: (
        input: { readMask?: { paths: string[] } },
        options?: { abort?: AbortSignal },
      ) => { responses: AsyncIterable<SubscribeCheckpointsFrameLike> };
    };
  },
  opts?: { abort?: AbortSignal },
): AsyncIterable<SubscribeCheckpointsFrameLike> {
  const call = client.subscriptionService.subscribeCheckpoints(
    { readMask: { paths: ['transactions.digest', 'transactions.balance_changes', 'transactions.timestamp', 'transactions.transaction'] } },
    opts?.abort ? { abort: opts.abort } : undefined,
  );
  for await (const frame of call.responses) {
    yield frame;
  }
}
