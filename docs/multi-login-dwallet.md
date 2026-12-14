# Multi-login dWallet access

Linking a second login (WaaP, a PQ ML-DSA-65 passkey, Slush) to a vault used to only record it in the alias registry. That login could not decrypt the Ika user secret share, so it could not sign. This adds Ika's native share re-encryption so a linked login can sign with the same dWallet.

## Flow

1. **Link.** An existing login signs `/api/alias/link`. The registry marks a `pending-key` handoff for the new login, one per curve (secp256k1 for ETH/Base/BTC, ed25519 for SOL).
2. **New login's first sign-in.** It derives its own seed (signature, passkey PRF or local secret, see `ika-user-seed.ts`) and publishes only the public half of its Ika encryption key (`/api/alias/share-key`). Non-deterministic wallets with no PRF/local seed fail here, before any share is re-encrypted to them.
3. **A login that holds the share** (the vault owner, or any login already accepted) registers the new key on Ika if needed (`coordinator::register_encryption_key`, signature-checked, so the holder can pay), decrypts and verifies its own share, and calls `requestReEncryptUserShareFor`. It records the new share id in the registry (`/api/alias/share-reencrypted`).
4. **The new login accepts.** It waits for the network to verify the proof, checks the share is encrypted to its own key and descends from the share the registry pinned, verifies the source login's signature over the dWallet output, then calls `acceptEncryptedUserShare` (state becomes `KeyHolderSigned`) and records it (`/api/alias/share-accepted`).
5. **Signing.** `createUserDWalletSignBackend` looks up the share encrypted to the current login's key (`pickShareForLogin`) instead of assuming the original. Single-login users are unchanged.

Seeds, decryption keys and decrypted shares stay in browser memory. The registry only stores public values (encryption key, signature, signer pubkey, share ids, digests).

## Revocation: what it does and doesn't do

Revoking a login deletes its handoff rows, so it is never offered, and the registry refuses to record, any future re-encryption to it.

**A share already re-encrypted to it cannot be clawed back.** Ika never deletes an `EncryptedUserSecretKeyShare`, and every copy holds the same secret. Removing access to a leaked share requires a new dWallet (and moving funds to its addresses). Ika's DKG currently has no user-share rotation for an existing dWallet that we verified.

**Mitigation:** the decrypted share alone cannot sign. Ika 2PC-MPC also needs the network's share, and the network only signs messages approved with the `DWalletCap`, which stays with the vault owner (Ika docs say the same: the recipient "cannot complete the signing process without the dWallet cap"). Revoking should also remove the login from the owner's Sui address aliases (`0x2::address_alias::remove`); the UI offers this (`buildRemoveAliasTx`).

## Signing as a linked login

A linked login signs with its own share, but `approve_message` needs the cap, which the primary address owns. The only no-handoff route is Sui's native address aliases (`0x2::address_alias`, max 8): if the linked login is an alias of the primary, it can send as the primary (`linkedSigningContext`). Otherwise it holds a share but cannot use the cap.

**Open question:** whether WaaP and Slush will sign a transaction whose sender is a different (aliased) address. Untested.

## Not done / blocked

- `contracts/passki-alias` (`passki_alias`) is still unpublished at address `0x0`. This PR does not publish it; the link list lives in the server registry.
- No on-chain run yet. Passki's Ika testnet support is blocked (`getIkaNetwork`: encryption-key table IDs are mainnet-only). A testnet run needs those wired, two test wallets with testnet SUI + IKA, a testnet dWallet, then link, publish key, re-encrypt, accept, sign with the second login (plus a Sui address alias for the sender part).
- Known SDK bug: in `@ika.xyz/sdk` 0.3.1 `IkaTransaction`'s internal `verifySecretShare` calls `verifyUserShare(...)` without `await`, so its check always passes. `reEncryptShareTo` awaits `verifyUserShare` itself before handing a share out.
- No spending limits or policy engine, by design.
