# Post-Quantum passki

> **In one line:** your fingerprint makes a Sui wallet that a quantum computer can't forge,
> with no seed phrase, no stored key, and no server ever holding anything that could sign for you.

Checked against Sui mainnet on 2026-12-13: protocol version **145**, feature flags
`mldsa65_auth = true` and `enable_gasless = true`. Verify it yourself:

```bash
curl -s https://graphql.mainnet.sui.io/graphql -H 'content-type: application/json' \
  -d '{"query":"{ epoch { protocolConfigs { protocolVersion featureFlags { key value } } } }"}' \
  | grep -o '"key":"\(mldsa65_auth\|enable_gasless\)","value":[a-z]*'
```

---

## 1. Why this matters

Almost every crypto wallet today signs with elliptic curves: Ed25519, secp256k1 (Bitcoin, Ethereum) or P-256. A large enough quantum computer running Shor's algorithm recovers the private key from a public key. On a blockchain your public key becomes public the first time you send, and it stays public forever. That makes "harvest now, forge later" a real plan: record the public keys today, then drain the accounts when the hardware arrives.

Nobody knows the date. What is known is that money and identities created today will still exist then. A wallet that's quantum-safe from day one never needs a migration.

## 2. What passki does

passki wallets sign with **ML-DSA-65**, the lattice-based signature scheme NIST standardised as **FIPS 204**. Sui supports it natively as signature scheme `0x07` (protocol 145). There's no wrapper contract and no bridge: these are ordinary Sui accounts that happen to be quantum-safe.

| | Value |
|---|---|
| Scheme | ML-DSA-65 (FIPS 204), Sui flag `0x07` |
| Public key | 1,952 bytes |
| Signature | 3,309 bytes (5,262 serialized with flag and public key) |
| Address | `0x` + BLAKE2b-256(`0x07` ‖ public key) |
| Security level | NIST category 3 (roughly AES-192) |

### From fingerprint to quantum-safe key, with nothing stored

```
passkey (Samsung Pass, iCloud, Google, Brave, Windows Hello, YubiKey…)
   │  WebAuthn PRF: HMAC-SHA-256 inside the authenticator, salted with
   │  SHA-256("passki/sui-mldsa65/v1")
   ▼
32-byte PRF output ── HKDF-SHA-256 (info "passki/sui-mldsa65/v1") ──▶ 32-byte seed
   ▼
ML-DSA-65 keygen(seed) ──▶ Sui 0x07 account
   ▼
sign the transaction, then wipe the seed and secret key from memory
```

* **Nothing to steal at rest.** The key is rebuilt in memory for each signature and erased right after. There's no key in localStorage, on a server, or in a backup file.
* **The secret never leaves the device.** The PRF output is computed inside the authenticator's secure hardware, and only that device's fingerprint or face unlock releases it.
* **The passkey part is quantum-safe too.** PRF is a symmetric primitive (HMAC-SHA-256). Grover's algorithm only halves its strength, from 256-bit to 128-bit, which is still far out of reach. The passkey's own P-256 login signature is used only between your browser and the authenticator, never on-chain.
* **Synced passkeys mean the same wallet everywhere.** If your passkey syncs (iCloud Keychain, Google Password Manager, Samsung Pass), every device derives the same account.

### The fallback, stated honestly

Some authenticators don't support PRF. On those, passki creates a **classic** wallet using Sui's standard passkey scheme (P-256, `0x06`), which isn't quantum-safe. That account can't derive extra keys either (see §3.2). Users on a classic wallet should be told plainly and offered a PQ wallet when they move to a PRF-capable device.

## 3. What post-quantum unlocks for passki

### 3.1 Quantum-safe money with no seed phrase
A fingerprint creates a Sui account that holds USDC and other tokens and is safe against both today's attackers and tomorrow's quantum ones. There are no 24 words to lose and nothing to write down. An optional export (`suiprivkey1…` plus a 24-word phrase) exists for people who want a paper backup, and it's generated in the browser on demand.

### 3.2 Unlimited private accounts from one passkey
Because the PRF output is a secret only your device can reproduce, passki can derive **as many independent PQ accounts as it needs** from one fingerprint, each from its own HKDF label. One prompt yields twenty addresses. This powers **private receiving (live)**: every payer gets a fresh, unlinkable, quantum-safe address, and the addresses never need SUI because USDC moves fee-free, so no gas top-up ever links them (see `docs/superpowers/specs/2026-12-12-private-receive-design.md`). Classic passkeys can't do this, because each new P-256 key needs its own passkey.

### 3.3 Free, quantum-safe stablecoin payments
Sui's fee-free stablecoin transfers (`enable_gasless`) and ML-DSA-65 accounts (`mldsa65_auth`) are both live. A passki PQ wallet holding only USDC can pay anyone with no SUI, sponsor or server key involved. (First live two-device run pending. If the network turns out to reject `0x07` signatures on gasless transactions, passki falls back to standard passkey signing for those sends.)

### 3.4 Names you can verify with quantum-safe signatures
A `.passki.eth` name can be bound to its owner's ML-DSA-65 key (`/api/ens/pq-bind`, published as the ENS text record `passki.pq`). Any app can then check a signature against `name.passki.eth` with `POST /api/pq/verify`. That makes "this message really came from alice.passki.eth" checkable long after classic signatures stop meaning anything.

### 3.5 Sign in with Passki, and AI agents, on PQ keys
Sign in with Passki reports whether the login was post-quantum. Agents on the metered AI gateway sign each request over its body hash with their `.passki.eth` key, so an agent's identity and spending authority can be PQ end to end.

### 3.6 PQ logins controlling cross-chain wallets
The `passki-alias` contract lets PQ logins act as controllers of a wallet's IKA dWallet caps, and the forgotten-wallet heir rule hands that control over. The Sui-side authority over a wallet's Bitcoin, Ethereum and Solana addresses can therefore be held by quantum-safe keys, even though those chains' own signatures aren't (§4).

## 4. What is *not* post-quantum, and won't be overstated

| Piece | Status | Why / plan |
|---|---|---|
| Bitcoin, Ethereum and Solana addresses (IKA dWallets) | Classic | Those chains only accept ECDSA or Ed25519 signatures, and IKA's 2PC-MPC is classical. Quantum safety there depends on those chains. Say "PQ on Sui," never "PQ everywhere." |
| Thunder messages (Seal threshold encryption) | Classic | Messages captured today could be decrypted later. **Plan:** wrap message keys with **ML-KEM-768** (FIPS 203) alongside Seal (hybrid). |
| Classic passkey wallets (P-256 fallback) | Classic | Device lacks PRF. **Plan:** detect this and offer a PQ wallet when the user moves to a PRF-capable device. |
| WaaP social logins and extension wallets | Classic | Their keys are outside passki's control. |
| Browser ↔ passki.xyz (TLS) | Usually hybrid PQ | Modern Chrome, Edge and Firefox negotiate X25519MLKEM768 with Cloudflare by default; older browsers don't. |
| Private receiving (address pool) | PQ addresses, but passki's server knows the pool | See §5. |

## 5. Stealth addresses and the PQ trade-off

Classic stealth addresses (EIP-5564) let a payer compute a one-time address for the recipient that only the recipient can find, so no server learns the link. They rely on elliptic-curve key addition (`spend_pub + H(shared)·G`), and **ML-DSA has no such property.** So today the choice is:

1. **PQ receive-address pool (live):** quantum-safe and unlinkable to the public, but passki's server knows which addresses belong to a name.
2. **Classic stealth:** server-blind, but not quantum-safe.
3. **PQ stealth (research):** the payer encapsulates to the recipient's **ML-KEM** public key and posts the ciphertext as an announcement. The recipient scans announcements, and funds are claimed into a fresh address from the PQ pool. This would be quantum-safe *and* server-blind. It needs a small Move escrow, so it costs gas (not fee-free), plus a scanner. It's the long-term target.

## 6. Roadmap

1. ~~Private receiving: PQ address pool.~~ Live 2026-12-12.
2. ML-KEM-768 hybrid wrapping for Thunder message keys.
3. A classic-to-PQ wallet upgrade flow with a fee-free USDC move.
4. PQ stealth: ML-KEM announcements plus escrow claim into the pool.
5. Keep this document checked against live chain flags. Every claim above should stay verifiable with one `curl`.
