/**
 * Circle CCTP V2 deposit_for_burn on Solana, built by hand (no @solana/web3.js), for the user's IKA ed25519 dWallet:
 * burns USDC on Solana and names the user's Sui address as the mint recipient. The dWallet is fee payer and owner;
 * Circle's program also needs a brand-new `message_sent_event_data` account to sign (a one-time account, holds no funds).
 * Account order and data layout match real mainnet burns (see sol-cctp-burn.test.ts).
 */
import { CCTP_DOMAIN, CCTP_V2, addressToBytes32, FALLBACK_FAST_FEE_BPS, FINALITY_FAST } from './cctp-v2.js';
import { b58decode, b58encode, buildMessage, deriveATA, findProgramAddress, type SolInstruction } from './server/solana-spl.js';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const DISC_DEPOSIT_FOR_BURN = new Uint8Array([0xd7, 0x3c, 0x3d, 0x2e, 0x72, 0x37, 0x80, 0xb0]); // sha256("global:deposit_for_burn")[..8]

const enc = (s: string) => new TextEncoder().encode(s);
const hex32 = (h: string) => { const c = h.replace(/^0x/, ''); return Uint8Array.from(c.match(/../g)!.map((b) => parseInt(b, 16))); };

export async function cctpSolanaBurnAccounts(p: { owner: string; rentPayer?: string; burnTokenAccount?: string; eventAccount: string; destinationDomain: number }) {
  const s = CCTP_V2.solana;
  const tmm = b58decode(s.tokenMessengerMinter);
  const mt = b58decode(s.messageTransmitter);
  const usdc = b58decode(s.usdc);
  const owner = b58decode(p.owner);
  const pda = async (seeds: Uint8Array[], prog: Uint8Array) => (await findProgramAddress(seeds, prog))[0];
  const burnTokenAccount = p.burnTokenAccount ? b58decode(p.burnTokenAccount) : await deriveATA(owner, usdc);
  const a = (pubkey: Uint8Array, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
  return [
    a(owner, true, false),
    a(b58decode(p.rentPayer ?? p.owner), true, true),
    a(await pda([enc('sender_authority')], tmm)),
    a(burnTokenAccount, false, true),
    a(await pda([enc('denylist_account'), owner], tmm)),
    a(await pda([enc('message_transmitter')], mt), false, true),
    a(await pda([enc('token_messenger')], tmm)),
    a(await pda([enc('remote_token_messenger'), enc(String(p.destinationDomain))], tmm)),
    a(await pda([enc('token_minter')], tmm)),
    a(await pda([enc('local_token'), usdc], tmm), false, true),
    a(usdc, false, true),
    a(b58decode(p.eventAccount), true, true),
    a(mt),
    a(tmm),
    a(b58decode(TOKEN_PROGRAM)),
    a(b58decode(SYSTEM_PROGRAM)),
    a(await pda([enc('__event_authority')], tmm)),
    a(tmm),
  ];
}

export function depositForBurnData(p: { amountMicro: bigint; destinationDomain: number; mintRecipientHex: string; destinationCallerHex?: string; maxFeeMicro: bigint; minFinalityThreshold: number }): Uint8Array {
  const out = new Uint8Array(96);
  const dv = new DataView(out.buffer);
  out.set(DISC_DEPOSIT_FOR_BURN, 0);
  dv.setBigUint64(8, p.amountMicro, true);
  dv.setUint32(16, p.destinationDomain, true);
  out.set(hex32(p.mintRecipientHex), 20);
  out.set(p.destinationCallerHex ? hex32(p.destinationCallerHex) : new Uint8Array(32), 52);
  dv.setBigUint64(84, p.maxFeeMicro, true);
  dv.setUint32(92, p.minFinalityThreshold, true);
  return out;
}

/** The unsigned legacy message plus its signer order: [dWallet (fee payer), one-time event account]. */
export async function buildSolanaBurnMessage(p: { owner: string; eventAccount: string; amountMicro: bigint; suiRecipient: string; recentBlockhash: string; maxFeeMicro?: bigint }) {
  const domain = CCTP_DOMAIN.sui;
  const maxFeeMicro = p.maxFeeMicro ?? (p.amountMicro * BigInt(FALLBACK_FAST_FEE_BPS) + 9_999n) / 10_000n;
  const ix: SolInstruction = {
    programId: b58decode(CCTP_V2.solana.tokenMessengerMinter),
    accounts: await cctpSolanaBurnAccounts({ owner: p.owner, eventAccount: p.eventAccount, destinationDomain: domain }),
    data: depositForBurnData({ amountMicro: p.amountMicro, destinationDomain: domain, mintRecipientHex: addressToBytes32('sui', p.suiRecipient), maxFeeMicro, minFinalityThreshold: FINALITY_FAST }),
  };
  const { message, signerCount } = buildMessage(b58decode(p.owner), [ix], b58decode(p.recentBlockhash));
  const keys: string[] = [];
  for (let i = 0; i < signerCount; i++) keys.push(b58encode(message.slice(4 + 32 * i, 4 + 32 * (i + 1))));
  return { message, signers: keys, maxFeeMicro };
}
