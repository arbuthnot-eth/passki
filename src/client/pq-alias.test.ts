import { describe, expect, test } from 'bun:test';
import { aliasObjectId, buildAddAliasTx, buildEnableAliasesTx, buildPqAliasProofTx, fetchAliasStatus } from './pq-alias.js';

const ME = '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28';
const PQ = '0x' + 'ab'.repeat(32);

describe('Sui address alias → post-quantum wallet', () => {
  test('derives the AddressAliases object id like the chain does', () => {
    // Verified against live mainnet AddressAliases objects (owner 0x434d… → 0x0018c7…)
    expect(aliasObjectId('0x434d9c12d07efd2910ba16f0afe5a9cc40dd4a8c6ba9a96ee10b900682e789df'))
      .toBe('0x0018c76a796d51f32f121ec8dba18dd0e4f6301e83566adbd2a57876f3b2e37c');
    expect(aliasObjectId(ME)).toBe('0xe9b0bd535bcb752837d4f16e562bc357471c5b5c364fd67a8967a78797abb981');
  });

  test('builds enable / add / proof transactions with the right calls', () => {
    const en = buildEnableAliasesTx(ME).getData();
    expect(en.sender).toBe(ME);
    const enCall = en.commands[0].MoveCall!;
    expect(`${enCall.package}::${enCall.module}::${enCall.function}`).toMatch(/0x0+2::address_alias::enable$/);

    const add = buildAddAliasTx(ME, PQ).getData();
    const addCall = add.commands[0].MoveCall!;
    expect(addCall.function).toBe('add');
    const objInput = add.inputs[0] as { UnresolvedObject?: { objectId: string } };
    expect(objInput.UnresolvedObject?.objectId).toBe(aliasObjectId(ME));

    const proof = buildPqAliasProofTx(ME).getData();
    expect(proof.sender).toBe(ME);
    expect(proof.commands.map((c) => c.$kind)).toEqual(['SplitCoins', 'TransferObjects']);
  });

  test('reads alias status (missing object → not enabled)', async () => {
    const none = await fetchAliasStatus(ME, (async () => new Response(JSON.stringify({ data: { object: null } }))) as typeof fetch);
    expect(none).toEqual({ objectId: aliasObjectId(ME), enabled: false, aliases: [] });
    const some = await fetchAliasStatus(ME, (async () => new Response(JSON.stringify({ data: { object: { asMoveObject: { contents: { json: { aliases: { contents: [ME, PQ] } } } } } } }))) as typeof fetch);
    expect(some.enabled).toBe(true);
    expect(some.aliases).toEqual([ME, PQ]);
  });
});
