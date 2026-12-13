/**
 * Browser flow for registering a .eth name from the payer's own EVM wallet (EIP-1193):
 * check available → quote → commit → wait ≥60 s on-chain → register (owner + resolver set).
 * The payer signs both transactions; nothing is signed server-side. Resumable: the secret and
 * commit tx are kept in localStorage, so a reload continues at the register step.
 */
import { decodeFunctionResult, encodeFunctionData, namehash } from 'viem';
import {
  ENS_ETH_CONTROLLER, ENS_REGISTER_ABI, MIN_COMMITMENT_AGE_SEC, MAX_COMMIT_AGE_SAFE_SEC, NAME_WRAPPER, NW_ABI,
  buildRegistration, commitCalldata, registerCalldata, valueWithBuffer,
} from './ens-register.js';

type Hex = `0x${string}`;
export type Eip1193 = { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> };
type Saved = { secret: Hex; owner: string; resolver: string; commitTx?: Hex; committedAt?: number };

const key = (label: string) => `ski:ens-reg:${label}`;
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log('[registerEnsName]', ...a);

async function call<T>(eth: Eip1193, fn: 'available' | 'rentPrice' | 'makeCommitment', args: unknown[]): Promise<T> {
  const data = encodeFunctionData({ abi: ENS_REGISTER_ABI, functionName: fn, args } as never);
  const out = (await eth.request({ method: 'eth_call', params: [{ to: ENS_ETH_CONTROLLER, data }, 'latest'] })) as Hex;
  return decodeFunctionResult({ abi: ENS_REGISTER_ABI, functionName: fn, data: out } as never) as T;
}

/** Polls ~12 min; null when the hash never lands (dropped, or the wallet replaced it with a sped-up tx). */
async function waitReceipt(eth: Eip1193, hash: Hex, sleep: (ms: number) => Promise<void>): Promise<{ status: string; blockNumber: Hex } | null> {
  for (let i = 0; i < 180; i++) {
    const r = (await eth.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as { status: string; blockNumber: Hex } | null;
    if (r) return r;
    await sleep(4000);
  }
  return null;
}

async function wrappedOwner(eth: Eip1193, label: string): Promise<string> {
  const data = encodeFunctionData({ abi: NW_ABI, functionName: 'ownerOf', args: [BigInt(namehash(`${label}.eth`))] });
  const out = (await eth.request({ method: 'eth_call', params: [{ to: NAME_WRAPPER, data }, 'latest'] })) as Hex;
  return String(decodeFunctionResult({ abi: NW_ABI, functionName: 'ownerOf', data: out })).toLowerCase();
}

function readSaved(label: string, owner: string, resolver: string): Saved | null {
  let v: unknown;
  try { v = JSON.parse(localStorage.getItem(key(label)) || 'null'); } catch { return null; }
  const o = v as Partial<Saved> | null;
  if (!o || typeof o.secret !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(o.secret)) return null;
  if (typeof o.owner !== 'string' || typeof o.resolver !== 'string') return null;
  if (o.owner.toLowerCase() !== owner.toLowerCase() || o.resolver.toLowerCase() !== resolver.toLowerCase()) return null;
  if (o.commitTx !== undefined && (typeof o.commitTx !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(o.commitTx))) return null;
  if (o.committedAt !== undefined && typeof o.committedAt !== 'number') return null;
  return o as Saved;
}

async function blockTime(eth: Eip1193, tag: Hex | 'latest'): Promise<number> {
  const b = (await eth.request({ method: 'eth_getBlockByNumber', params: [tag, false] })) as { timestamp: Hex };
  return Number(BigInt(b.timestamp));
}

function newSecret(): Hex {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
}

export async function registerEnsName(
  eth: Eip1193,
  p: { label: string; owner: string; resolver: string; confirm?: (msg: string) => boolean; sleep?: (ms: number) => Promise<void> },
): Promise<{ ok: true; commitTx: Hex; registerTx: Hex } | { ok: false; error: string }> {
  const ask = p.confirm ?? ((m: string) => window.confirm(m));
  const sleep = p.sleep ?? realSleep;
  try {
    const label = p.label.trim().toLowerCase();
    const [from] = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
    if (!from) return { ok: false, error: 'No EVM account connected' };
    try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] }); } catch { /* the chain check below decides */ }
    if ((await eth.request({ method: 'eth_chainId' })) !== '0x1') return { ok: false, error: 'Switch the wallet to Ethereum mainnet' };

    if (!(await call<boolean>(eth, 'available', [label]))) return { ok: false, error: `${label}.eth is not available (someone holds it)` };

    // Resume: a saved commit for the same owner + resolver is reused (also mid-wait, before its receipt).
    let saved: Saved = readSaved(label, p.owner, p.resolver) ?? { secret: newSecret(), owner: p.owner, resolver: p.resolver };
    const save = () => localStorage.setItem(key(label), JSON.stringify(saved));

    if (saved.commitTx && saved.committedAt === undefined) {
      const rc = await waitReceipt(eth, saved.commitTx, sleep);
      if (rc && rc.status === '0x1') { saved.committedAt = await blockTime(eth, rc.blockNumber); save(); }
      else saved = { secret: newSecret(), owner: p.owner, resolver: p.resolver }; // dropped or reverted: start over
    }
    if (saved.committedAt !== undefined && (await blockTime(eth, 'latest')) - saved.committedAt > MAX_COMMIT_AGE_SAFE_SEC) {
      localStorage.removeItem(key(label));
      return { ok: false, error: 'The saved commit is too old for ENS (over 24 h). Run registerEnsName again to start over.' };
    }

    if (!saved.commitTx) {
      if (!ask(`Step 1 of 2 — commit to registering ${label}.eth\n\nOwner: ${p.owner}\nResolver: ${p.resolver}\nPaid by: ${from}\n\nThis only costs gas. Step 2 (≈60 s later) pays for the name.`)) return { ok: false, error: 'Cancelled' };
      // Commitment from the contract itself, for the secret actually being committed.
      const commitment = await call<Hex>(eth, 'makeCommitment', [buildRegistration({ label, owner: p.owner, resolver: p.resolver, secret: saved.secret })]);
      const commitTx = (await eth.request({ method: 'eth_sendTransaction', params: [{ from, to: ENS_ETH_CONTROLLER, data: commitCalldata(commitment), value: '0x0' }] })) as Hex;
      saved = { ...saved, commitTx };
      save();
      log('commit sent', commitTx);
      const rc = await waitReceipt(eth, commitTx, sleep);
      if (!rc || rc.status !== '0x1') { localStorage.removeItem(key(label)); return { ok: false, error: `Commit did not confirm: ${commitTx}` }; }
      saved.committedAt = await blockTime(eth, rc.blockNumber);
      save();
    }
    const regFinal = buildRegistration({ label, owner: p.owner, resolver: p.resolver, secret: saved.secret });

    // The register must land in a block at least MIN_COMMITMENT_AGE_SEC after the commit's block.
    while ((await blockTime(eth, 'latest')) < saved.committedAt! + MIN_COMMITMENT_AGE_SEC + 12) await sleep(5000);

    const price = await call<{ base: bigint; premium: bigint }>(eth, 'rentPrice', [label, regFinal.duration]);
    const value = valueWithBuffer(price.base + price.premium);
    const fmt = (w: bigint) => (Number(w) / 1e18).toFixed(5);
    const premiumLine = price.premium > 0n ? `\nIncludes a temporary ENS premium of ${fmt(price.premium)} ETH.` : '';
    if (!ask(`Step 2 of 2 — register ${label}.eth for 1 year\n\nSends up to ${fmt(value)} ETH (any excess is refunded) plus gas.${premiumLine}\nOwner: ${p.owner}\nResolver: ${p.resolver}`)) return { ok: false, error: 'Cancelled before payment (the commit stays valid for 24 h)' };
    // Re-check everything that could have changed while the dialog was open.
    if ((await eth.request({ method: 'eth_chainId' })) !== '0x1') return { ok: false, error: 'Wallet left Ethereum mainnet; switch back and run again (the commit is kept)' };
    if ((await blockTime(eth, 'latest')) - saved.committedAt! > MAX_COMMIT_AGE_SAFE_SEC) {
      localStorage.removeItem(key(label));
      return { ok: false, error: 'The commit expired while waiting. Run registerEnsName again to start over.' };
    }
    if (!(await call<boolean>(eth, 'available', [label]))) return { ok: false, error: `${label}.eth was taken before step 2` };
    const registerTx = (await eth.request({ method: 'eth_sendTransaction', params: [{ from, to: ENS_ETH_CONTROLLER, data: registerCalldata(regFinal), value: `0x${value.toString(16)}` }] })) as Hex;
    log('register sent', registerTx);
    const rr = await waitReceipt(eth, registerTx, sleep);
    if (!rr) {
      // Wallets that speed a tx up replace its hash; trust the chain, not the receipt.
      if ((await wrappedOwner(eth, label)) === p.owner.toLowerCase()) { localStorage.removeItem(key(label)); return { ok: true, commitTx: saved.commitTx!, registerTx }; }
      return { ok: false, error: `No receipt for ${registerTx} yet and ${label}.eth is not registered to the owner. Check etherscan.io before retrying.` };
    }
    if (rr.status !== '0x1') return { ok: false, error: `Register reverted (only gas was spent): ${registerTx}` };
    localStorage.removeItem(key(label));
    return { ok: true, commitTx: saved.commitTx!, registerTx };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
