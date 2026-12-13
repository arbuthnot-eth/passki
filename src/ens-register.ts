/**
 * Register a .eth name through ENS's ETHRegistrarController (mainnet), which takes a single
 * `Registration` struct (checked live: the older 8-argument makeCommitment reverts).
 * Two transactions from the payer's wallet: commit(hash), then ≥60 s later register(struct)
 * with ETH. The owner and resolver are set in the same register call, so no follow-up tx.
 */
import { encodeFunctionData, isAddress, parseAbi, zeroAddress } from 'viem';

export const ENS_ETH_CONTROLLER = '0x59E16fcCd424Cc24e280Be16E11Bcd56fb0CE547';
export const ONE_YEAR_SEC = 31_536_000n;
export const MIN_COMMITMENT_AGE_SEC = 60;

export const ENS_REGISTER_ABI = parseAbi([
  'struct Registration { string label; address owner; uint256 duration; bytes32 secret; address resolver; bytes[] data; uint8 reverseRecord; bytes32 referrer; }',
  'function makeCommitment(Registration registration) pure returns (bytes32)',
  'function commit(bytes32 commitment)',
  'function register(Registration registration) payable',
  'function rentPrice(string label, uint256 duration) view returns ((uint256 base, uint256 premium))',
  'function available(string label) view returns (bool)',
]);

type Hex = `0x${string}`;
export interface Registration {
  label: string; owner: Hex; duration: bigint; secret: Hex; resolver: Hex;
  data: Hex[]; reverseRecord: number; referrer: Hex;
}

export function buildRegistration(p: { label: string; owner: string; resolver: string; secret: Hex; durationSec?: bigint }): Registration {
  const label = p.label.trim().toLowerCase();
  if (!/^[a-z0-9-]{3,63}$/.test(label)) throw new Error(`Invalid .eth label: "${p.label}" (3–63 letters, digits, hyphens; no ".eth")`);
  for (const [k, v] of [['owner', p.owner], ['resolver', p.resolver]] as const) {
    if (!isAddress(v, { strict: false }) || v.toLowerCase() === zeroAddress) throw new Error(`Invalid ${k} address: ${v}`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(p.secret)) throw new Error('secret must be 32 bytes of hex');
  return {
    label, owner: p.owner as Hex, duration: p.durationSec ?? ONE_YEAR_SEC, secret: p.secret,
    resolver: p.resolver as Hex, data: [], reverseRecord: 0, referrer: `0x${'00'.repeat(32)}`,
  };
}

export const commitCalldata = (commitment: Hex): Hex =>
  encodeFunctionData({ abi: ENS_REGISTER_ABI, functionName: 'commit', args: [commitment] });

export const registerCalldata = (r: Registration): Hex =>
  encodeFunctionData({ abi: ENS_REGISTER_ABI, functionName: 'register', args: [r] });

/** Price can move between quote and register; the controller refunds anything above the price. */
export const valueWithBuffer = (wei: bigint): bigint => (wei * 105n) / 100n;

/** ENS NameWrapper (mainnet): .eth names registered through the controller are wrapped; ownerOf(uint256(namehash)). */
export const NAME_WRAPPER = '0xD4416b13d2b3a9aBae7AcD5D6C2BbDBE25686401';
export const NW_ABI = parseAbi(['function ownerOf(uint256 id) view returns (address)']);
/** ENS rejects a register whose commit is older than maxCommitmentAge (86 400 s); stop a little before. */
export const MAX_COMMIT_AGE_SAFE_SEC = 86_000;
