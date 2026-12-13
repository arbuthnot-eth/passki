/**
 * Browser flow for registering a .eth name from the payer's own EVM wallet (EIP-1193):
 * check available → quote → commit → wait ≥60 s on-chain → register (owner + resolver set).
 * The payer signs both transactions; nothing is signed server-side. Resumable: the secret and
 * commit tx are kept in localStorage, so a reload continues at the register step.
 */
import { decodeFunctionResult, encodeFunctionData } from 'viem';
import {
  ENS_ETH_CONTROLLER, ENS_REGISTER_ABI, MIN_COMMITMENT_AGE_SEC,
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

async function waitReceipt(eth: Eip1193, hash: Hex, sleep: (ms: number) => Promise<void>): Promise<{ status: string; blockNumber: Hex }> {
  for (let i = 0; i < 180; i++) {
    const r = (await eth.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as { status: string; blockNumber: Hex } | null;
    if (r) return r;
    await sleep(4000);
  }
  throw new Error(`No receipt for ${hash} after 12 minutes — check it on etherscan.io`);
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

    let saved: Saved | null = null;
    try { saved = JSON.parse(localStorage.getItem(key(label)) || 'null'); } catch { saved = null; }
    const fresh = saved && saved.owner.toLowerCase() === p.owner.toLowerCase() && saved.resolver.toLowerCase() === p.resolver.toLowerCase()
      && saved.committedAt && Date.now() / 1000 - saved.committedAt < 86_000;
    if (!fresh) saved = { secret: newSecret(), owner: p.owner, resolver: p.resolver };
    const reg = buildRegistration({ label, owner: p.owner, resolver: p.resolver, secret: saved!.secret });
    const commitment = await call<Hex>(eth, 'makeCommitment', [reg]);

    if (!fresh || !saved!.commitTx) {
      if (!ask(`Step 1 of 2 — commit to registering ${label}.eth\n\nOwner: ${p.owner}\nResolver: ${p.resolver}\nPaid by: ${from}\n\nThis only costs gas. Step 2 (≈60 s later) pays for the name.`)) return { ok: false, error: 'Cancelled' };
      const commitTx = (await eth.request({ method: 'eth_sendTransaction', params: [{ from, to: ENS_ETH_CONTROLLER, data: commitCalldata(commitment), value: '0x0' }] })) as Hex;
      saved = { ...saved!, commitTx };
      localStorage.setItem(key(label), JSON.stringify(saved));
      log('commit sent', commitTx);
      const rc = await waitReceipt(eth, commitTx, sleep);
      if (rc.status !== '0x1') return { ok: false, error: `Commit failed: ${commitTx}` };
      saved.committedAt = await blockTime(eth, rc.blockNumber);
      localStorage.setItem(key(label), JSON.stringify(saved));
    }

    // The register must land in a block at least MIN_COMMITMENT_AGE_SEC after the commit's block.
    while ((await blockTime(eth, 'latest')) < saved!.committedAt! + MIN_COMMITMENT_AGE_SEC + 12) await sleep(5000);

    const price = await call<{ base: bigint; premium: bigint }>(eth, 'rentPrice', [label, reg.duration]);
    const value = valueWithBuffer(price.base + price.premium);
    const eth4 = (Number(value) / 1e18).toFixed(5);
    if (!ask(`Step 2 of 2 — register ${label}.eth for 1 year\n\nSends up to ${eth4} ETH (any excess is refunded) plus gas.\nOwner: ${p.owner}\nResolver: ${p.resolver}`)) return { ok: false, error: 'Cancelled before payment (the commit stays valid for 24 h)' };
    if (!(await call<boolean>(eth, 'available', [label]))) return { ok: false, error: `${label}.eth was taken before step 2` };
    const registerTx = (await eth.request({ method: 'eth_sendTransaction', params: [{ from, to: ENS_ETH_CONTROLLER, data: registerCalldata(reg), value: `0x${value.toString(16)}` }] })) as Hex;
    log('register sent', registerTx);
    const rr = await waitReceipt(eth, registerTx, sleep);
    if (rr.status !== '0x1') return { ok: false, error: `Register failed: ${registerTx}` };
    localStorage.removeItem(key(label));
    return { ok: true, commitTx: saved!.commitTx!, registerTx };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
