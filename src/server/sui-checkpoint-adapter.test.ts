import { describe, expect, test } from 'bun:test';
import { SUI_ULTRON_ADDRESS, USDC_COIN_TYPE } from './sui-inbound.js';
import {
  checkpointFrameToInboundPayload,
  collectInboundFromCheckpointFrames,
} from './sui-checkpoint-adapter.js';

describe('Sui checkpoint gRPC adapter', () => {
  test('maps a SubscribeCheckpoints frame into extractInboundToUltron input', () => {
    const payload = checkpointFrameToInboundPayload({
      cursor: 42n,
      checkpoint: {
        sequenceNumber: 42n,
        digest: 'cp-digest',
        transactions: [
          {
            digest: 'tx-1',
            timestamp: { seconds: 1_700_000_000n, nanos: 0 },
            transaction: { sender: '0xsender' },
            balanceChanges: [
              {
                owner: { address: SUI_ULTRON_ADDRESS },
                coinType: USDC_COIN_TYPE,
                amount: '10000042',
              },
            ],
          },
        ],
      },
    });

    expect(payload).toEqual({
      transactions: [
        {
          digest: 'tx-1',
          timestampMs: 1_700_000_000_000,
          sender: '0xsender',
          balanceChanges: [
            {
              owner: { AddressOwner: SUI_ULTRON_ADDRESS },
              coinType: USDC_COIN_TYPE,
              amount: '10000042',
            },
          ],
        },
      ],
    });
  });

  test('progress-only frames yield no inbound activity', () => {
    expect(checkpointFrameToInboundPayload({ cursor: 7n })).toEqual({ transactions: [] });
  });

  test('collectInboundFromCheckpointFrames extracts ultron credits without a background loop', async () => {
    async function* frames() {
      yield { cursor: 1n };
      yield {
        cursor: 2n,
        checkpoint: {
          transactions: [
            {
              digest: 'hit',
              timestamp: { seconds: 10n, nanos: 0 },
              transaction: { sender: '0xfrom' },
              balanceChanges: [
                {
                  owner: { address: SUI_ULTRON_ADDRESS },
                  coinType: USDC_COIN_TYPE,
                  amount: '5000042',
                },
              ],
            },
          ],
        },
      };
    }

    const inbound = await collectInboundFromCheckpointFrames(frames());
    expect(inbound).toHaveLength(1);
    expect(inbound[0]!.digest).toBe('hit');
    expect(inbound[0]!.amountMist).toBe(5_000_042n);
  });
});
