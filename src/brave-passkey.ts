/**
 * Brave Passkey — Post-Quantum Sui ML-DSA-65 (FIPS 204, Protocol 145, flag 0x07)
 * Wallet Standard adapter backed by WebAuthn PRF, with automatic SIP-9 P-256 (0x06)
 * fallback on authenticators without PRF support.
 *
 * Security model:
 *   - WebAuthn PRF evaluates a hardware-bound symmetric secret inside Brave's
 *     passkey authenticator (quantum-resistant symmetric primitive).
 *   - HKDF-SHA256 derives a 32-byte FIPS 204 ML-DSA-65 seed strictly in memory.
 *   - `ml_dsa65.keygen(seed)` produces a real Sui Mainnet Protocol 145 `0x07`
 *     address (1,952-byte pubkey) and 3,309-byte PQ signatures.
 *   - ZERO raw private keys or seeds are ever stored in localStorage or sent to
 *     any server; every sign re-derives via biometric WebAuthn PRF and wipes
 *     the seed + secretKey immediately after signing.
 */

import { registerWallet } from '@wallet-standard/wallet';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import {
  BrowserPasskeyProvider,
  PasskeyKeypair,
  PasskeyPublicKey,
  findCommonPublicKey,
  type BrowserPasswordProviderOptions,
} from '@mysten/sui/keypairs/passkey';
import { fromBase64, toBase64 } from '@mysten/bcs';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Secp256k1Keypair } from '@mysten/sui/keypairs/secp256k1';
import { Secp256r1Keypair } from '@mysten/sui/keypairs/secp256r1';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english.js';
import { grpcUrl, raceExecuteTransaction } from './rpc.js';
import {
  decodeSuiPrivateKeyPQ,
  deriveMlDsa65Keypair,
  encodeMlDsa65PrivateKey,
  mlDsa65SeedToMnemonic,
  signSuiPersonalMessageMlDsa65,
  signSuiTransactionMlDsa65,
  type MlDsa65KeypairMaterial,
} from './sui-pq.js';

export const BRAVE_PASSKEY_WALLET_NAME = 'Brave Passkey';
const CREDS_STORAGE_KEY = 'ski:brave-passkey-creds:v1';
const WALLET_KEYS_STORAGE_KEY = `ski:wallet-keys:${BRAVE_PASSKEY_WALLET_NAME}`;
const PQ_PRF_DOMAIN = 'passki/sui-mldsa65/v1';

/**
 * WMO alphabetical storm/hurricane naming sequence for human-memorable passkeys
 * (1st passkey = Andrea, 2nd = Barry, 3rd = Chantal, … — users can override with
 * any custom name or handle before saving).
 */
export const STORM_PASSKEY_NAMES = [
  'Andrea', 'Barry', 'Chantal', 'Dexter', 'Erin', 'Fernand', 'Gabrielle',
  'Humberto', 'Imelda', 'Jerry', 'Karen', 'Lorenzo', 'Melissa', 'Nestor',
  'Olga', 'Pablo', 'Rebekah', 'Sebastien', 'Tanya', 'Van', 'Wendy',
  'Alvin', 'Barbara', 'Cosme', 'Dalila', 'Erick', 'Flossie', 'Gil',
  'Henriette', 'Ivo', 'Juliette', 'Kiko', 'Lorena', 'Mario', 'Narda',
  'Octave', 'Priscilla', 'Raymond', 'Sonia', 'Tico', 'Velma', 'Wallis',
  'Xina', 'York', 'Zelda',
] as const;

/** Sanitize a user-supplied passkey label, or return empty string if blank. */
export function sanitizePasskeyLabel(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .trim()
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .slice(0, 48);
}

/** Pick the next unused alphabetical storm/hurricane name for a new Passki passkey. */
export function nextStormPasskeyName(existingLabels?: string[]): string {
  const used = new Set(
    (existingLabels ?? loadStoredBravePasskeys().map((c) => c.label || ''))
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const name of STORM_PASSKEY_NAMES) {
    if (!used.has(name.toLowerCase())) return name;
  }
  for (let n = 2; n < 100; n++) {
    for (const name of STORM_PASSKEY_NAMES) {
      const candidate = `${name} ${n}`;
      if (!used.has(candidate.toLowerCase())) return candidate;
    }
  }
  return `Storm ${used.size + 1}`;
}

/** Official Brave Software Lion emblem (orange-red mane gradient + white lion face + crown accent) on a dark tile (38×38). */
export const BRAVE_LION_ICON_SVG = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" aria-label="Brave Passkey" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><defs><linearGradient id="brv-o" x1="0%" y1="51%" x2="100%" y2="51%"><stop offset="40%" stop-color="#FF5500"/><stop offset="60%" stop-color="#FF2000"/></linearGradient><linearGradient id="brv-r" x1="2%" y1="51%" x2="100%" y2="51%"><stop offset="0%" stop-color="#FF452A"/><stop offset="100%" stop-color="#FF2000"/></linearGradient></defs><rect width="38" height="38" rx="8" fill="#181214"/><svg x="4" y="4" width="30" height="30" viewBox="0 0 2770 2770"><path fill="url(#brv-o)" d="M2395 723l60-147-170-176c-92-92-288-38-288-38l-222-252H992L769 363s-196-53-288 37L311 575l60 147-75 218 250 953c52 204 87 283 234 387l457 310c44 27 98 74 147 74s103-47 147-74l457-310c147-104 182-183 234-387l250-953z"/><path fill="#FFFFFF" d="M1935 524s287 347 287 420c0 75-36 94-72 133l-215 230c-20 20-63 54-38 113 25 60 60 134 20 210-40 77-110 128-155 120a820 820 0 01-190-90c-38-25-160-126-160-165s126-110 150-124c23-16 130-78 132-102s2-30-30-90-88-140-80-192c10-52 100-80 167-105l207-78c16-8 12-15-36-20-48-4-183-22-244-5s-163 43-173 57c-8 14-16 14-7 62l58 315c4 40 12 67-30 77-44 10-117 27-142 27s-99-17-142-27-35-37-30-77c4-40 48-268 57-315 10-48 1-48-7-62-10-14-113-40-174-57-60-17-196 1-244 6-48 4-52 10-36 20l207 77c66 25 158 53 167 105 10 53-47 132-80 192s-32 66-30 90 110 86 132 102c24 15 150 85 150 124s-119 140-159 165a820 820 0 01-190 90c-45 8-115-43-156-120-40-76-4-150 20-210 25-60-17-92-38-113l-215-230c-35-37-71-57-71-131s287-420 287-420l273 44c32 0 103-27 168-50 65-20 110-22 110-22s44 0 110 22 136 50 168 50c33 0 275-47 275-47zm-215 1328c18 10 7 32-10 44l-254 198c-20 20-52 50-73 50s-52-30-73-50a13200 13200 0 00-255-198c-16-12-27-33-10-44l150-80a870 870 0 01188-73c15 0 110 34 187 73l150 80z"/><path fill="url(#brv-r)" d="M1999 363l-224-253H992L769 363s-196-53-288 37c0 0 260-23 350 123l276 47c32 0 103-27 168-50 65-20 110-22 110-22s44 0 110 22 136 50 168 50c33 0 275-47 275-47 90-146 350-123 350-123-92-92-288-38-288-38"/></svg></svg>`;

export const BRAVE_LION_ICON_DATA_URI =
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(BRAVE_LION_ICON_SVG)}` as `data:image/svg+xml;charset=utf-8,${string}`;

export type BravePasskeyScheme = 'MLDSA65' | 'Passkey';

export interface StoredPasskeyCred {
  /** 'MLDSA65' = Sui Protocol 145 Post-Quantum (0x07); 'Passkey' = SIP-9 P-256 fallback (0x06). */
  scheme?: BravePasskeyScheme;
  /** Human-readable passkey name (e.g. alphabetical hurricane name or custom user label). */
  label?: string;
  address: string;
  /**
   * Set for a Sui address-alias account: `address` is the (classical) wallet address and
   * `signerAddress` is this passkey's ML-DSA-65 0x07 address, listed in AddressAliases(address).
   */
  signerAddress?: string;
  publicKeyB64: string;
  credentialIdB64?: string;
  createdAt: number;
}

export function loadStoredBravePasskeys(): StoredPasskeyCred[] {
  try {
    const raw = localStorage.getItem(CREDS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (c): c is StoredPasskeyCred =>
        Boolean(c && typeof c.address === 'string' && typeof c.publicKeyB64 === 'string'),
    );
  } catch {
    return [];
  }
}

export function saveStoredBravePasskey(cred: StoredPasskeyCred): StoredPasskeyCred[] {
  const existing = loadStoredBravePasskeys().filter((c) => c.address !== cred.address);
  const next = [cred, ...existing];
  try {
    localStorage.setItem(CREDS_STORAGE_KEY, JSON.stringify(next));
    const prevKeys: string[] = JSON.parse(localStorage.getItem(WALLET_KEYS_STORAGE_KEY) || '[]');
    if (!prevKeys.includes(cred.address)) {
      localStorage.setItem(WALLET_KEYS_STORAGE_KEY, JSON.stringify([cred.address, ...prevKeys]));
    }
  } catch {}
  return next;
}

export function isBravePasskeyPQ(address: string | null | undefined): boolean {
  if (!address) return false;
  const match = loadStoredBravePasskeys().find(
    (c) => c.address.toLowerCase() === address.toLowerCase(),
  );
  return match?.scheme === 'MLDSA65';
}

function getHostname(): string {
  return typeof window !== 'undefined' && window.location?.hostname
    ? window.location.hostname
    : 'passki.xyz';
}

/** Deterministic 32-byte WebAuthn PRF evaluation salt for Sui ML-DSA-65 seed derivation. */
export async function getPqPrfSalt(): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(PQ_PRF_DOMAIN));
  return new Uint8Array(digest);
}

/** Derive a 32-byte FIPS 204 ML-DSA-65 seed from raw WebAuthn PRF output via HKDF-SHA256. */
export async function derivePqSeedFromPrf(prfOutput: Uint8Array): Promise<Uint8Array> {
  const ikm = await crypto.subtle.importKey(
    'raw',
    prfOutput as BufferSource,
    'HKDF',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('passki-sui-pq'),
      info: new TextEncoder().encode(PQ_PRF_DOMAIN),
    },
    ikm,
    256,
  );
  return new Uint8Array(bits);
}

function extractPrfFirst(cred: PublicKeyCredential | null): Uint8Array | null {
  if (!cred || typeof cred.getClientExtensionResults !== 'function') return null;
  const ext = cred.getClientExtensionResults() as {
    prf?: { results?: { first?: ArrayBuffer | ArrayBufferView } };
  };
  const first = ext?.prf?.results?.first;
  if (!first) return null;
  if (first instanceof Uint8Array) return new Uint8Array(first);
  if (ArrayBuffer.isView(first)) {
    return new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
  }
  return new Uint8Array(first);
}

/** Request a live WebAuthn PRF assertion to ephemerally derive the user's ML-DSA-65 keypair. */
async function assertPqKeypairFromPasskey(credentialId?: Uint8Array): Promise<{
  keypair: MlDsa65KeypairMaterial;
  credentialId: Uint8Array;
} | null> {
  const salt = await getPqPrfSalt();
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: challenge as BufferSource,
      userVerification: 'required',
      timeout: 60000,
      ...(credentialId
        ? { allowCredentials: [{ type: 'public-key' as const, id: credentialId as BufferSource }] }
        : {}),
      extensions: {
        prf: { eval: { first: salt as BufferSource } },
      } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;

  const prfRaw = extractPrfFirst(assertion);
  if (!assertion || !prfRaw) return null;
  const seed = await derivePqSeedFromPrf(prfRaw);
  prfRaw.fill(0);
  try {
    const keypair = deriveMlDsa65Keypair(seed);
    return { keypair, credentialId: new Uint8Array(assertion.rawId) };
  } finally {
    seed.fill(0);
  }
}

function makeSip9Provider(label?: string): BrowserPasskeyProvider {
  const hostname = getHostname();
  const clean = sanitizePasskeyLabel(label) || nextStormPasskeyName();
  const opts: BrowserPasswordProviderOptions = {
    rp: {
      name: 'Passki',
      id: hostname,
    },
    user: {
      name: clean,
      displayName: clean,
    },
    authenticatorSelection: {
      authenticatorAttachment: undefined,
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    },
  };
  return new BrowserPasskeyProvider('Passki', opts);
}

function toWalletAccount(cred: StoredPasskeyCred): WalletAccount {
  const pubBytes = fromBase64(cred.publicKeyB64);
  const isPq = cred.scheme === 'MLDSA65';
  const namePart = cred.label ? `${cred.label} · ` : '';
  if (cred.signerAddress) {
    return {
      address: cred.address,
      publicKey: pubBytes,
      chains: ['sui:mainnet'],
      features: ['sui:signPersonalMessage', 'sui:signTransaction', 'sui:signAndExecuteTransaction'],
      label: `${namePart}PQ alias`,
    };
  }
  return {
    address: cred.address,
    publicKey: pubBytes,
    chains: ['sui:mainnet'],
    features: [
      'sui:signPersonalMessage',
      'sui:signTransaction',
      'sui:signAndExecuteTransaction',
    ],
    label: isPq ? `${namePart}PQ ML-DSA-65` : `${namePart}SIP-9 Passkey`,
  };
}

async function resolveTransactionBytes(txInput: unknown): Promise<Uint8Array> {
  if (txInput instanceof Uint8Array) return txInput;
  if (typeof txInput === 'string') return fromBase64(txInput);
  if (txInput && typeof txInput === 'object') {
    const obj = txInput as {
      build?: (opts: { client: SuiGrpcClient }) => Promise<Uint8Array>;
    };
    if (typeof obj.build === 'function') {
      const client = new SuiGrpcClient({ network: 'mainnet', baseUrl: grpcUrl });
      return await obj.build({ client });
    }
  }
  throw new Error('Unsupported transaction input for Brave Passkey signing');
}

type ChangeListener = (event: { accounts: readonly WalletAccount[] }) => void;

let registeredWallet: Wallet | null = null;
const changeListeners = new Set<ChangeListener>();
let activeAccounts: WalletAccount[] = [];

function emitAccountsChange(next: WalletAccount[]) {
  activeAccounts = next;
  for (const fn of changeListeners) {
    try {
      fn({ accounts: activeAccounts });
    } catch {}
  }
}

export function getBravePasskeyWallet(): Wallet | null {
  return registeredWallet;
}

/**
 * Create a brand-new Post-Quantum Sui ML-DSA-65 (Protocol 145, 0x07) account
 * backed by a hardware WebAuthn PRF passkey. Falls back cleanly to SIP-9 P-256
 * (0x06) only if the authenticator does not expose WebAuthn PRF.
 */
export async function createBravePasskeyAccount(customLabel?: string): Promise<{
  wallet: Wallet;
  address: string;
  scheme: BravePasskeyScheme;
  label: string;
}> {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('WebAuthn passkeys are not supported in this browser context');
  }
  const wallet = registerBravePasskeyWallet();
  if (!wallet) throw new Error('Brave Passkey wallet unavailable');

  const hostname = getHostname();
  const label = sanitizePasskeyLabel(customLabel) || nextStormPasskeyName();
  const salt = await getPqPrfSalt();
  const challenge = new Uint8Array(32);
  const userId = new Uint8Array(16);
  crypto.getRandomValues(challenge);
  crypto.getRandomValues(userId);

  const created = (await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Passki', id: hostname },
      user: {
        id: userId as BufferSource,
        name: label,
        displayName: label,
      },
      challenge: challenge as BufferSource,
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      timeout: 60000,
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'required',
      },
      extensions: {
        prf: { eval: { first: salt as BufferSource } },
      } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;

  if (!created) {
    throw new Error('Passkey creation cancelled');
  }

  const credId = new Uint8Array(created.rawId);
  let prfRaw = extractPrfFirst(created);

  // Samsung Pass / Android fallback: create() may omit prf.results.first even when get() supports PRF.
  if (!prfRaw) {
    try {
      const asserted = await assertPqKeypairFromPasskey(credId);
      if (asserted) {
        const { keypair } = asserted;
        try {
          const cred: StoredPasskeyCred = {
            scheme: 'MLDSA65',
            label,
            address: keypair.address,
            publicKeyB64: toBase64(keypair.publicKey),
            credentialIdB64: toBase64(credId),
            createdAt: Date.now(),
          };
          const all = saveStoredBravePasskey(cred);
          emitAccountsChange(all.map(toWalletAccount));
          return { wallet, address: keypair.address, scheme: 'MLDSA65', label };
        } finally {
          keypair.wipe();
        }
      }
    } catch {
      // Fall through to SIP-9 P-256 if PRF is unsupported on this authenticator
    }
  }

  if (prfRaw) {
    const seed = await derivePqSeedFromPrf(prfRaw);
    prfRaw.fill(0);
    const keypair = deriveMlDsa65Keypair(seed);
    seed.fill(0);
    try {
      const cred: StoredPasskeyCred = {
        scheme: 'MLDSA65',
        label,
        address: keypair.address,
        publicKeyB64: toBase64(keypair.publicKey),
        credentialIdB64: toBase64(credId),
        createdAt: Date.now(),
      };
      const all = saveStoredBravePasskey(cred);
      emitAccountsChange(all.map(toWalletAccount));
      return { wallet, address: keypair.address, scheme: 'MLDSA65', label };
    } finally {
      keypair.wipe();
    }
  }

  // Fallback for authenticators without WebAuthn PRF: native Sui SIP-9 P-256 (0x06)
  const keypair = await PasskeyKeypair.getPasskeyInstance(makeSip9Provider(label));
  const pubkey = keypair.getPublicKey();
  const address = pubkey.toSuiAddress();
  const sip9CredId = keypair.getCredentialId();
  const cred: StoredPasskeyCred = {
    scheme: 'Passkey',
    label,
    address,
    publicKeyB64: toBase64(pubkey.toRawBytes()),
    ...(sip9CredId ? { credentialIdB64: toBase64(sip9CredId) } : {}),
    createdAt: Date.now(),
  };
  const all = saveStoredBravePasskey(cred);
  emitAccountsChange(all.map(toWalletAccount));
  return { wallet, address, scheme: 'Passkey', label };
}

/**
 * Recover an existing Brave Passkey account on a new device/session.
 * For PQ ML-DSA-65 passkeys, a single WebAuthn PRF assertion recovers the exact
 * Sui 0x07 address deterministically. Falls back to SIP-9 P-256 recovery if PRF is absent.
 */
export async function recoverBravePasskeyAccount(): Promise<{
  wallet: Wallet;
  address: string;
  scheme: BravePasskeyScheme;
}> {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('WebAuthn passkeys are not supported in this browser context');
  }
  const wallet = registerBravePasskeyWallet();
  if (!wallet) throw new Error('Brave Passkey wallet unavailable');

  const asserted = await assertPqKeypairFromPasskey();
  if (asserted) {
    const { keypair, credentialId } = asserted;
    try {
      const cred: StoredPasskeyCred = {
        scheme: 'MLDSA65',
        address: keypair.address,
        publicKeyB64: toBase64(keypair.publicKey),
        credentialIdB64: toBase64(credentialId),
        createdAt: Date.now(),
      };
      const all = saveStoredBravePasskey(cred);
      emitAccountsChange(all.map(toWalletAccount));
      return { wallet, address: keypair.address, scheme: 'MLDSA65' };
    } finally {
      keypair.wipe();
    }
  }

  // Fallback: SIP-9 P-256 two-assertion recovery
  const provider = makeSip9Provider();
  const msg1 = new TextEncoder().encode(`passki-recover-1:${Date.now()}`);
  const pks1 = await PasskeyKeypair.signAndRecover(provider, msg1);
  const msg2 = new TextEncoder().encode(`passki-recover-2:${Date.now() + 1}`);
  const pks2 = await PasskeyKeypair.signAndRecover(provider, msg2);
  const commonPk = findCommonPublicKey(pks1, pks2);
  const pk = new PasskeyPublicKey(commonPk.toRawBytes());
  const address = pk.toSuiAddress();
  const cred: StoredPasskeyCred = {
    scheme: 'Passkey',
    address,
    publicKeyB64: toBase64(pk.toRawBytes()),
    createdAt: Date.now(),
  };
  const all = saveStoredBravePasskey(cred);
  emitAccountsChange(all.map(toWalletAccount));
  return { wallet, address, scheme: 'Passkey' };
}

/** Ephemerally sign a payload using either ML-DSA-65 (PRF) or SIP-9 Passkey. */
async function signWithCred<T>(
  cred: StoredPasskeyCred,
  handlers: {
    mldsa65: (kp: MlDsa65KeypairMaterial) => T;
    sip9: (kp: PasskeyKeypair) => Promise<T>;
  },
): Promise<T> {
  if (cred.scheme === 'MLDSA65') {
    const credId = cred.credentialIdB64 ? fromBase64(cred.credentialIdB64) : undefined;
    const asserted = await assertPqKeypairFromPasskey(credId);
    if (!asserted) {
      throw new Error('Authenticator did not return WebAuthn PRF secret for ML-DSA-65 signing');
    }
    const { keypair } = asserted;
    try {
      if (keypair.address !== (cred.signerAddress ?? cred.address)) {
        throw new Error('Selected passkey does not match this ML-DSA-65 Sui address');
      }
      return handlers.mldsa65(keypair);
    } finally {
      keypair.wipe();
    }
  }
  const pubBytes = fromBase64(cred.publicKeyB64);
  const credId = cred.credentialIdB64 ? fromBase64(cred.credentialIdB64) : undefined;
  const kp = new PasskeyKeypair(pubBytes, makeSip9Provider(), credId);
  return await handlers.sip9(kp);
}

/** Register the Brave Passkey Wallet Standard adapter once per page load. */
export function registerBravePasskeyWallet(): Wallet | null {
  if (registeredWallet) return registeredWallet;
  if (typeof window === 'undefined' || typeof window.PublicKeyCredential === 'undefined') {
    return null;
  }

  activeAccounts = loadStoredBravePasskeys().map(toWalletAccount);

  const findCred = (account?: WalletAccount): StoredPasskeyCred => {
    const creds = loadStoredBravePasskeys();
    if (account?.address) {
      const match = creds.find((c) => c.address === account.address);
      if (match) return match;
    }
    if (creds.length > 0) return creds[0];
    throw new Error('No Brave Passkey credential found — create or recover a passkey first');
  };

  const wallet: Wallet = {
    version: '1.0.0',
    name: BRAVE_PASSKEY_WALLET_NAME,
    icon: BRAVE_LION_ICON_DATA_URI,
    chains: ['sui:mainnet'],
    get accounts() {
      return activeAccounts;
    },
    features: {
      'standard:connect': {
        version: '1.0.0',
        async connect(input?: { silent?: boolean }) {
          const creds = loadStoredBravePasskeys();
          if (creds.length > 0) {
            const accounts = creds.map(toWalletAccount);
            emitAccountsChange(accounts);
            return { accounts };
          }
          if (input?.silent) {
            return { accounts: [] };
          }
          await createBravePasskeyAccount();
          return { accounts: activeAccounts };
        },
      },
      'standard:disconnect': {
        version: '1.0.0',
        async disconnect() {
          // Keep saved passkey metadata in localStorage for future legend relogin.
        },
      },
      'standard:events': {
        version: '1.0.0',
        on(event: string, listener: ChangeListener) {
          if (event !== 'change') return () => {};
          changeListeners.add(listener);
          return () => {
            changeListeners.delete(listener);
          };
        },
      },
      'sui:signPersonalMessage': {
        version: '1.1.0',
        async signPersonalMessage(input: { message: Uint8Array; account: WalletAccount }) {
          const cred = findCred(input.account);
          return await signWithCred(cred, {
            mldsa65: (kp) => signSuiPersonalMessageMlDsa65(input.message, kp.secretKey, kp.publicKey),
            sip9: (kp) => kp.signPersonalMessage(input.message),
          });
        },
      },
      'sui:signTransaction': {
        version: '2.0.0',
        async signTransaction(input: { transaction: unknown; account: WalletAccount }) {
          const cred = findCred(input.account);
          const bytes = await resolveTransactionBytes(input.transaction);
          return await signWithCred(cred, {
            mldsa65: (kp) => signSuiTransactionMlDsa65(bytes, kp.secretKey, kp.publicKey),
            sip9: (kp) => kp.signTransaction(bytes),
          });
        },
      },
      'sui:signAndExecuteTransaction': {
        version: '2.0.0',
        async signAndExecuteTransaction(input: { transaction: unknown; account: WalletAccount }) {
          const cred = findCred(input.account);
          const bytes = await resolveTransactionBytes(input.transaction);
          const { bytes: b64Bytes, signature } = await signWithCred(cred, {
            mldsa65: (kp) => signSuiTransactionMlDsa65(bytes, kp.secretKey, kp.publicKey),
            sip9: (kp) => kp.signTransaction(bytes),
          });
          return await raceExecuteTransaction(b64Bytes, signature);
        },
      },
    },
  };

  registeredWallet = wallet;
  try {
    registerWallet(wallet as unknown as Parameters<typeof registerWallet>[0]);
  } catch {}
  return wallet;
}

/**
 * Biometrically extract a Brave PQ Passkey's standard Sui `suiprivkey1...` (0x07)
 * and 24-word BIP-39 backup phrase strictly in the browser (never touches a server).
 */
export async function extractBravePasskeySecret(targetAddress?: string): Promise<{
  address: string;
  suiprivkey: string;
  mnemonic24: string;
  scheme: 'MLDSA65';
}> {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('WebAuthn passkeys are not supported in this browser');
  }
  const creds = loadStoredBravePasskeys();
  const matched = targetAddress
    ? creds.find((c) => c.address.toLowerCase() === targetAddress.toLowerCase())
    : creds.find((c) => c.scheme === 'MLDSA65');
  const credId = matched?.credentialIdB64 ? fromBase64(matched.credentialIdB64) : undefined;

  let asserted: Awaited<ReturnType<typeof assertPqKeypairFromPasskey>>;
  try {
    asserted = await assertPqKeypairFromPasskey(credId);
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'NotAllowedError' || name === 'AbortError') {
      throw new Error('Passkey verification cancelled or timed out.');
    }
    throw err;
  }
  if (!asserted) {
    throw new Error(
      'This authenticator did not return a PRF secret — key export requires a PRF-capable passkey.',
    );
  }
  const { keypair } = asserted;
  try {
    const suiprivkey = encodeMlDsa65PrivateKey(keypair.seed);
    const mnemonic24 = mlDsa65SeedToMnemonic(keypair.seed);
    return {
      address: keypair.address,
      suiprivkey,
      mnemonic24,
      scheme: 'MLDSA65',
    };
  } finally {
    keypair.wipe();
  }
}

export const IMPORTED_LOCAL_WALLET_NAME = 'Passki Key';

const LOCAL_KEY_ICON_SVG = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" aria-label="Imported Key"><rect width="38" height="38" rx="8" fill="#14532d"/><svg x="7" y="7" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#86efac" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M10.85 12.15L19 4"/><path d="M18 5l2 2"/><path d="M15 8l2 2"/></svg></svg>`;
const LOCAL_KEY_ICON_URI =
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(LOCAL_KEY_ICON_SVG)}` as `data:image/svg+xml;charset=utf-8,${string}`;

type EphemeralSigner =
  | { kind: 'mldsa65'; kp: MlDsa65KeypairMaterial }
  | { kind: 'classical'; kp: Ed25519Keypair | Secp256k1Keypair | Secp256r1Keypair };

let localWallet: Wallet | null = null;
let localSigner: EphemeralSigner | null = null;
let localAccounts: WalletAccount[] = [];
const localChangeListeners = new Set<ChangeListener>();

function wipeLocalSigner() {
  if (localSigner?.kind === 'mldsa65') localSigner.kp.wipe();
  localSigner = null;
  localAccounts = [];
  for (const fn of localChangeListeners) {
    try { fn({ accounts: [] }); } catch {}
  }
}

/** True when an in-memory imported local key is loaded for the given address. */
export function canExtractImportedLocalSecret(targetAddress?: string | null): boolean {
  if (!localSigner || localAccounts.length === 0) return false;
  if (!targetAddress) return true;
  return localAccounts[0].address.toLowerCase() === targetAddress.toLowerCase();
}

/** Extract the currently loaded in-memory imported local key (never leaves the browser). */
export function extractImportedLocalSecret(targetAddress?: string | null): {
  address: string;
  suiprivkey: string;
  mnemonic24?: string;
  scheme: string;
} {
  if (!localSigner || localAccounts.length === 0) {
    throw new Error('Imported key session expired — re-import to extract.');
  }
  const addr = localAccounts[0].address;
  if (targetAddress && addr.toLowerCase() !== targetAddress.toLowerCase()) {
    throw new Error('This imported key is not loaded in memory.');
  }
  if (localSigner.kind === 'mldsa65') {
    return {
      address: addr,
      suiprivkey: encodeMlDsa65PrivateKey(localSigner.kp.seed),
      mnemonic24: mlDsa65SeedToMnemonic(localSigner.kp.seed),
      scheme: 'MLDSA65',
    };
  }
  return {
    address: addr,
    suiprivkey: localSigner.kp.getSecretKey(),
    scheme: localSigner.kp.getKeyScheme(),
  };
}

/**
 * Import a Sui private key (`suiprivkey1...` classical or PQ `0x07`, 64-hex seed)
 * or 12/24-word BIP-39 recovery phrase strictly in browser memory (never persisted
 * to localStorage and never sent to any server).
 */
export async function importEphemeralSuiKey(
  rawInput: string,
  preferPQ = false,
): Promise<{ wallet: Wallet; address: string; scheme: string }> {
  const cleaned = rawInput.trim().replace(/\s+/g, ' ');
  if (!cleaned) throw new Error('Enter a suiprivkey1… key or 12/24-word recovery phrase');

  let signer: EphemeralSigner;
  let schemeLabel: string;
  let address: string;
  let pubBytes: Uint8Array;

  if (cleaned.startsWith('suiprivkey1')) {
    const decoded = decodeSuiPrivateKeyPQ(cleaned);
    schemeLabel = decoded.scheme;
    if (decoded.scheme === 'MLDSA65') {
      const kp = deriveMlDsa65Keypair(decoded.secretKey);
      decoded.secretKey.fill(0);
      signer = { kind: 'mldsa65', kp };
      address = kp.address;
      pubBytes = kp.publicKey;
    } else if (decoded.scheme === 'ED25519') {
      const kp = Ed25519Keypair.fromSecretKey(decoded.secretKey);
      decoded.secretKey.fill(0);
      signer = { kind: 'classical', kp };
      address = kp.toSuiAddress();
      pubBytes = kp.getPublicKey().toRawBytes();
    } else if (decoded.scheme === 'Secp256k1') {
      const kp = Secp256k1Keypair.fromSecretKey(decoded.secretKey);
      decoded.secretKey.fill(0);
      signer = { kind: 'classical', kp };
      address = kp.toSuiAddress();
      pubBytes = kp.getPublicKey().toRawBytes();
    } else {
      const kp = Secp256r1Keypair.fromSecretKey(decoded.secretKey);
      decoded.secretKey.fill(0);
      signer = { kind: 'classical', kp };
      address = kp.toSuiAddress();
      pubBytes = kp.getPublicKey().toRawBytes();
    }
  } else if (/^(?:0x)?[0-9a-fA-F]{64}$/.test(cleaned)) {
    const hex = cleaned.replace(/^0x/i, '');
    const seed = new Uint8Array(32);
    for (let i = 0; i < 32; i++) seed[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (preferPQ) {
      const kp = deriveMlDsa65Keypair(seed);
      seed.fill(0);
      signer = { kind: 'mldsa65', kp };
      schemeLabel = 'MLDSA65';
      address = kp.address;
      pubBytes = kp.publicKey;
    } else {
      const kp = Ed25519Keypair.fromSecretKey(seed);
      seed.fill(0);
      signer = { kind: 'classical', kp };
      schemeLabel = 'ED25519';
      address = kp.toSuiAddress();
      pubBytes = kp.getPublicKey().toRawBytes();
    }
  } else if (cleaned.includes(' ')) {
    const lower = cleaned.toLowerCase();
    if (!validateMnemonic(lower, englishWordlist)) {
      throw new Error('Invalid BIP-39 recovery phrase (check word spelling & count)');
    }
    const words = lower.split(' ');
    if (preferPQ && words.length === 24) {
      const entropy = mnemonicToEntropy(lower, englishWordlist);
      const kp = deriveMlDsa65Keypair(entropy);
      entropy.fill(0);
      signer = { kind: 'mldsa65', kp };
      schemeLabel = 'MLDSA65';
      address = kp.address;
      pubBytes = kp.publicKey;
    } else if (preferPQ) {
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lower)));
      const kp = deriveMlDsa65Keypair(hash);
      hash.fill(0);
      signer = { kind: 'mldsa65', kp };
      schemeLabel = 'MLDSA65';
      address = kp.address;
      pubBytes = kp.publicKey;
    } else {
      const kp = Ed25519Keypair.deriveKeypair(lower);
      signer = { kind: 'classical', kp };
      schemeLabel = 'ED25519';
      address = kp.toSuiAddress();
      pubBytes = kp.getPublicKey().toRawBytes();
    }
  } else {
    throw new Error('Unrecognized key format (use suiprivkey1…, 64-char hex, or 12/24-word phrase)');
  }

  wipeLocalSigner();
  localSigner = signer;
  localAccounts = [
    {
      address,
      publicKey: pubBytes,
      chains: ['sui:mainnet'],
      features: [
        'sui:signPersonalMessage',
        'sui:signTransaction',
        'sui:signAndExecuteTransaction',
      ],
      label: `Imported (${schemeLabel})`,
    },
  ];

  if (!localWallet) {
    localWallet = {
      version: '1.0.0',
      name: IMPORTED_LOCAL_WALLET_NAME,
      icon: LOCAL_KEY_ICON_URI,
      chains: ['sui:mainnet'],
      get accounts() {
        return localAccounts;
      },
      features: {
        'standard:connect': {
          version: '1.0.0',
          async connect() {
            return { accounts: localAccounts };
          },
        },
        'standard:disconnect': {
          version: '1.0.0',
          async disconnect() {
            wipeLocalSigner();
          },
        },
        'standard:events': {
          version: '1.0.0',
          on(event: string, listener: ChangeListener) {
            if (event !== 'change') return () => {};
            localChangeListeners.add(listener);
            return () => { localChangeListeners.delete(listener); };
          },
        },
        'sui:signPersonalMessage': {
          version: '1.1.0',
          async signPersonalMessage(input: { message: Uint8Array }) {
            if (!localSigner) throw new Error('Imported key session expired — re-import to sign');
            if (localSigner.kind === 'mldsa65') {
              return signSuiPersonalMessageMlDsa65(
                input.message,
                localSigner.kp.secretKey,
                localSigner.kp.publicKey,
              );
            }
            return await localSigner.kp.signPersonalMessage(input.message);
          },
        },
        'sui:signTransaction': {
          version: '2.0.0',
          async signTransaction(input: { transaction: unknown }) {
            if (!localSigner) throw new Error('Imported key session expired — re-import to sign');
            const bytes = await resolveTransactionBytes(input.transaction);
            if (localSigner.kind === 'mldsa65') {
              return signSuiTransactionMlDsa65(
                bytes,
                localSigner.kp.secretKey,
                localSigner.kp.publicKey,
              );
            }
            return await localSigner.kp.signTransaction(bytes);
          },
        },
        'sui:signAndExecuteTransaction': {
          version: '2.0.0',
          async signAndExecuteTransaction(input: { transaction: unknown }) {
            if (!localSigner) throw new Error('Imported key session expired — re-import to sign');
            const bytes = await resolveTransactionBytes(input.transaction);
            const signed =
              localSigner.kind === 'mldsa65'
                ? signSuiTransactionMlDsa65(bytes, localSigner.kp.secretKey, localSigner.kp.publicKey)
                : await localSigner.kp.signTransaction(bytes);
            return await raceExecuteTransaction(signed.bytes, signed.signature);
          },
        },
      },
    };
    try {
      registerWallet(localWallet as unknown as Parameters<typeof registerWallet>[0]);
    } catch {}
  } else {
    for (const fn of localChangeListeners) {
      try { fn({ accounts: localAccounts }); } catch {}
    }
  }

  return { wallet: localWallet, address, scheme: schemeLabel };
}

/**
 * Post-quantum username binding: derive this device's ML-DSA-65 key from a Passki passkey
 * (WebAuthn PRF), let the caller build a message that names the key's own address, sign it,
 * and wipe the key. If this device has no PQ passkey yet, one is created first.
 */
/** Pick (or create) this device's PQ passkey. `preferAddress` selects the passkey for a known 0x07 address. */
async function _pqCredentialId(preferAddress?: string): Promise<Uint8Array | undefined> {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('Passkeys are not supported in this browser');
  }
  const pqCreds = loadStoredBravePasskeys().filter((c) => c.scheme === 'MLDSA65' && c.credentialIdB64);
  const preferred = preferAddress ? pqCreds.find((c) => c.address.toLowerCase() === preferAddress.toLowerCase()) : undefined;
  if (preferred) return fromBase64(preferred.credentialIdB64!);
  if (pqCreds.length === 1) return fromBase64(pqCreds[0].credentialIdB64!);
  if (pqCreds.length === 0 && !preferAddress) {
    const created = await createBravePasskeyAccount();
    if (created.scheme !== 'MLDSA65') {
      throw new Error("This device's passkeys don't support PRF, so they can't hold a post-quantum key");
    }
    const fresh = loadStoredBravePasskeys().find((c) => c.address === created.address && c.credentialIdB64);
    return fresh ? fromBase64(fresh.credentialIdB64!) : undefined;
  }
  return undefined; // let the OS passkey picker choose
}

/** One passkey prompt → this device's ML-DSA-65 (0x07) address. The key is wiped immediately. */
export async function getPqPasskeyAddress(): Promise<string> {
  const asserted = await assertPqKeypairFromPasskey(await _pqCredentialId());
  if (!asserted) throw new Error("That passkey doesn't support PRF — pick a Passki PQ passkey");
  try { return asserted.keypair.address; } finally { asserted.keypair.wipe(); }
}

/**
 * Sign Sui TransactionData with the PQ passkey. Used for address-alias transactions whose
 * SENDER is another address (the classical wallet) that lists `expectPqAddress` as an alias.
 */
export async function signTxWithPqPasskey(txBytes: Uint8Array, expectPqAddress: string): Promise<string> {
  const asserted = await assertPqKeypairFromPasskey(await _pqCredentialId(expectPqAddress));
  if (!asserted) throw new Error("That passkey doesn't support PRF — pick a Passki PQ passkey");
  const { keypair } = asserted;
  try {
    if (keypair.address.toLowerCase() !== expectPqAddress.toLowerCase()) {
      throw new Error(`Wrong passkey: it holds ${keypair.address.slice(0, 10)}…, the alias is ${expectPqAddress.slice(0, 10)}…`);
    }
    return signSuiTransactionMlDsa65(txBytes, keypair.secretKey, keypair.publicKey).signature;
  } finally {
    keypair.wipe();
  }
}

export async function signWithPqPasskey(
  buildMessage: (pqAddress: string) => Uint8Array,
): Promise<{ pqAddress: string; signature: string; message: Uint8Array }> {
  const asserted = await assertPqKeypairFromPasskey(await _pqCredentialId());
  if (!asserted) throw new Error("That passkey doesn't support PRF — pick a Passki PQ passkey");
  const { keypair } = asserted;
  try {
    const message = buildMessage(keypair.address);
    const { signature } = signSuiPersonalMessageMlDsa65(message, keypair.secretKey, keypair.publicKey);
    return { pqAddress: keypair.address, signature, message };
  } finally {
    keypair.wipe();
  }
}

/**
 * Everyday PQ signing for an existing wallet: add a passkey account whose ADDRESS is the
 * classical wallet and whose SIGNER is this device's ML-DSA-65 key. Valid on-chain once
 * `pqAddress` is in AddressAliases(walletAddress) (see src/client/pq-alias.ts).
 */
export function addPqAliasAccount(walletAddress: string, pqAddress: string, label?: string): StoredPasskeyCred {
  const pqCred = loadStoredBravePasskeys().find(
    (c) => c.scheme === 'MLDSA65' && !c.signerAddress && c.address.toLowerCase() === pqAddress.toLowerCase(),
  );
  if (!pqCred?.credentialIdB64) throw new Error('This device has no passkey for that PQ key');
  const cred: StoredPasskeyCred = {
    scheme: 'MLDSA65',
    label: label || pqCred.label,
    address: walletAddress.toLowerCase(),
    signerAddress: pqCred.address,
    publicKeyB64: pqCred.publicKeyB64,
    credentialIdB64: pqCred.credentialIdB64,
    createdAt: Date.now(),
  };
  const all = saveStoredBravePasskey(cred);
  emitAccountsChange(all.map(toWalletAccount));
  return cred;
}

export function findPqAliasAccount(walletAddress: string): StoredPasskeyCred | null {
  return loadStoredBravePasskeys().find((c) => !!c.signerAddress && c.address.toLowerCase() === walletAddress.toLowerCase()) ?? null;
}
