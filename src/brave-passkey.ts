/**
 * Brave Passkey — Native Sui SIP-9 WebAuthn P-256 Wallet Standard adapter.
 *
 * Brave Browser does not yet ship native Sui address management, but has
 * first-class WebAuthn Passkey support. Sui natively verifies WebAuthn P-256
 * (flag 0x06, SIP-9) signatures on-chain, so Brave (and any WebAuthn browser)
 * can act as a real self-custodial Sui wallet directly inside Passki.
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
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { grpcUrl, raceExecuteTransaction } from './rpc.js';

export const BRAVE_PASSKEY_WALLET_NAME = 'Brave Passkey';
const CREDS_STORAGE_KEY = 'ski:brave-passkey-creds:v1';
const WALLET_KEYS_STORAGE_KEY = `ski:wallet-keys:${BRAVE_PASSKEY_WALLET_NAME}`;

/** Iconic geometric Brave Lion emblem on a clean dark-ember rounded tile (38×38). */
export const BRAVE_LION_ICON_SVG = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" aria-label="Brave Passkey" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><defs><linearGradient id="brv-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#ff5500"/><stop offset="58%" stop-color="#fb542b"/><stop offset="100%" stop-color="#e32444"/></linearGradient></defs><rect width="38" height="38" rx="8" fill="#181214"/><path d="M19 6.5L13.5 8.2L10 6.8L8.4 10.6L10.3 13.8L8.8 18.8L12.1 26.8L19 31.8L25.9 26.8L29.2 18.8L27.7 13.8L29.6 10.6L28 6.8L24.5 8.2L19 6.5Z" fill="url(#brv-g)"/><path d="M19 10.8L13.4 12.6L14.5 16.4L12.4 18.3L14.7 24.4L19 27.6L23.3 24.4L25.6 18.3L23.5 16.4L24.6 12.6L19 10.8Z" fill="#fff7ed"/><path d="M19 14.2L16.2 17.5L19 20.4L21.8 17.5L19 14.2Z" fill="#fb542b"/><path d="M16.2 22.1L19 24.4L21.8 22.1L19 20.9L16.2 22.1Z" fill="#fb542b"/></svg>`;

export const BRAVE_LION_ICON_DATA_URI =
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(BRAVE_LION_ICON_SVG)}` as `data:image/svg+xml;charset=utf-8,${string}`;

export interface StoredPasskeyCred {
  address: string;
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

function makeProvider(): BrowserPasskeyProvider {
  const hostname =
    typeof window !== 'undefined' && window.location?.hostname
      ? window.location.hostname
      : 'passki.xyz';
  const opts: BrowserPasswordProviderOptions = {
    rp: {
      name: 'Passki (Brave Passkey)',
      id: hostname,
    },
    user: {
      name: `passki@${hostname}`,
      displayName: 'Passki Sui Account',
    },
    authenticatorSelection: {
      // Omit authenticatorAttachment so Brave Browser natively offers its built-in
      // platform passkey manager (macOS/Windows/Android/iOS) AND hardware keys.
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
  return {
    address: cred.address,
    publicKey: pubBytes,
    chains: ['sui:mainnet'],
    features: [
      'sui:signPersonalMessage',
      'sui:signTransaction',
      'sui:signAndExecuteTransaction',
    ],
    label: 'Brave Passkey',
  };
}

function keypairFromCred(cred: StoredPasskeyCred): PasskeyKeypair {
  const pubBytes = fromBase64(cred.publicKeyB64);
  const credId = cred.credentialIdB64 ? fromBase64(cred.credentialIdB64) : undefined;
  return new PasskeyKeypair(pubBytes, makeProvider(), credId);
}

async function resolveTransactionBytes(txInput: unknown): Promise<Uint8Array> {
  if (txInput instanceof Uint8Array) return txInput;
  if (typeof txInput === 'string') return fromBase64(txInput);
  if (txInput && typeof txInput === 'object') {
    const obj = txInput as {
      build?: (opts: { client: SuiGrpcClient }) => Promise<Uint8Array>;
      toJSON?: () => Promise<string> | string;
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

/** Create a brand-new Sui SIP-9 P-256 passkey credential via WebAuthn. */
export async function createBravePasskeyAccount(): Promise<{ wallet: Wallet; address: string }> {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('WebAuthn passkeys are not supported in this browser context');
  }
  const wallet = registerBravePasskeyWallet();
  if (!wallet) throw new Error('Brave Passkey wallet unavailable');

  const keypair = await PasskeyKeypair.getPasskeyInstance(makeProvider());
  const pubkey = keypair.getPublicKey();
  const address = pubkey.toSuiAddress();
  const credId = keypair.getCredentialId();
  const cred: StoredPasskeyCred = {
    address,
    publicKeyB64: toBase64(pubkey.toRawBytes()),
    ...(credId ? { credentialIdB64: toBase64(credId) } : {}),
    createdAt: Date.now(),
  };
  const all = saveStoredBravePasskey(cred);
  emitAccountsChange(all.map(toWalletAccount));
  return { wallet, address };
}

/**
 * Recover an existing Sui SIP-9 passkey account on a new device/session
 * using two WebAuthn assertions and `findCommonPublicKey`.
 */
export async function recoverBravePasskeyAccount(): Promise<{ wallet: Wallet; address: string }> {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('WebAuthn passkeys are not supported in this browser context');
  }
  const wallet = registerBravePasskeyWallet();
  if (!wallet) throw new Error('Brave Passkey wallet unavailable');

  const provider = makeProvider();
  const msg1 = new TextEncoder().encode(`passki-recover-1:${Date.now()}`);
  const pks1 = await PasskeyKeypair.signAndRecover(provider, msg1);
  const msg2 = new TextEncoder().encode(`passki-recover-2:${Date.now() + 1}`);
  const pks2 = await PasskeyKeypair.signAndRecover(provider, msg2);
  const commonPk = findCommonPublicKey(pks1, pks2);
  const pk = new PasskeyPublicKey(commonPk.toRawBytes());
  const address = pk.toSuiAddress();
  const cred: StoredPasskeyCred = {
    address,
    publicKeyB64: toBase64(pk.toRawBytes()),
    createdAt: Date.now(),
  };
  const all = saveStoredBravePasskey(cred);
  emitAccountsChange(all.map(toWalletAccount));
  return { wallet, address };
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
          // Keep saved passkey metadata in localStorage for future legend relogin,
          // just detach the active session cleanly.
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
          const kp = keypairFromCred(findCred(input.account));
          return await kp.signPersonalMessage(input.message);
        },
      },
      'sui:signTransaction': {
        version: '2.0.0',
        async signTransaction(input: { transaction: unknown; account: WalletAccount }) {
          const kp = keypairFromCred(findCred(input.account));
          const bytes = await resolveTransactionBytes(input.transaction);
          return await kp.signTransaction(bytes);
        },
      },
      'sui:signAndExecuteTransaction': {
        version: '2.0.0',
        async signAndExecuteTransaction(input: { transaction: unknown; account: WalletAccount }) {
          const kp = keypairFromCred(findCred(input.account));
          const bytes = await resolveTransactionBytes(input.transaction);
          const { bytes: b64Bytes, signature } = await kp.signTransaction(bytes);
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
