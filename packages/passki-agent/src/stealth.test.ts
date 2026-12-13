import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from './index.js';
import { deriveAgentStealthKeys, deriveAppEvmStealthAddress, deriveAppSeed, generateStealthAddressFor, normalizeAppScope } from './stealth.js';
import { checkStealthAnnouncement, computeStealthPrivateKey, parseStealthMetaAddress } from '../../../src/stealth-eip5564.js';
import { decodeSuiPrivateKeyPQ, deriveMlDsa65Keypair } from '../../../src/sui-pq.js';

const seedOf = (a: PasskiAgent) => decodeSuiPrivateKeyPQ(a.toKeyFile().privateKey).secretKey;

describe('per-app unlinkable addresses', () => {
  test('normalizes app scopes from URLs, hosts and ids; rejects junk', () => {
    expect(normalizeAppScope('https://Example.com/login?x=1')).toBe('example.com');
    expect(normalizeAppScope(' API.example.com:8443 ')).toBe('api.example.com:8443');
    expect(normalizeAppScope('claude-code')).toBe('claude-code');
    expect(() => normalizeAppScope('')).toThrow(/required/);
    expect(() => normalizeAppScope('bad app!')).toThrow(/Invalid app/);
  });

  test('Sui: deterministic per app, different per app, never the main address, and signs as itself', () => {
    const agent = PasskiAgent.generate();
    const a1 = agent.forApp('example.com').address;
    expect(agent.forApp('https://EXAMPLE.com/x').address).toBe(a1); // same scope → same address
    const a2 = agent.forApp('other.app').address;
    const a3 = agent.forApp('claude-code').address;
    expect(new Set([agent.address, a1, a2, a3]).size).toBe(4);
    for (const a of [a1, a2, a3]) expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    // Re-derivable from the key file alone.
    expect(PasskiAgent.from(agent.toKeyFile()).forApp('example.com').address).toBe(a1);
    // Another agent gets a different address for the same app.
    expect(PasskiAgent.generate().forApp('example.com').address).not.toBe(a1);
    // The app seed is an ordinary ML-DSA-65 seed whose address matches.
    expect(deriveMlDsa65Keypair(deriveAppSeed(seedOf(agent), 'example.com')).address).toBe(a1);
    expect(agent.forApp('example.com').name).toBeNull();
  });

  test('EVM: ERC-5564 stealth address per app that the agent recovers and nobody else matches', () => {
    const agent = PasskiAgent.generate();
    const seed = seedOf(agent);
    const keys = deriveAgentStealthKeys(seed);
    expect(agent.stealthMetaAddress()).toBe(keys.metaAddress);
    expect(parseStealthMetaAddress(keys.metaAddress).metaAddress).toBe(keys.metaAddress);

    const s1 = deriveAppEvmStealthAddress(seed, 'example.com');
    expect(deriveAppEvmStealthAddress(seed, 'example.com').stealthAddress).toBe(s1.stealthAddress);
    const s2 = deriveAppEvmStealthAddress(seed, 'other.app');
    expect(s2.stealthAddress).not.toBe(s1.stealthAddress);
    expect(s2.ephemeralPubKey).not.toBe(s1.ephemeralPubKey);

    // Owner side: the standard scan finds it and the recovered key controls it.
    const spendPub33 = parseStealthMetaAddress(keys.metaAddress).spendingPubKey;
    const scan = checkStealthAnnouncement({ announcement: s1, viewPriv32: keys.viewPriv32, spendPub33 });
    expect(scan.matched).toBe(true);
    const rec = computeStealthPrivateKey({ ephemeralPubKey: s1.ephemeralPubKey, viewPriv32: keys.viewPriv32, spendPriv32: keys.spendPriv32 });
    expect(rec.stealthAddress).toBe(s1.stealthAddress);

    // Someone else's view key does not link it.
    const stranger = deriveAgentStealthKeys(seedOf(PasskiAgent.generate()));
    expect(checkStealthAnnouncement({ announcement: s1, viewPriv32: stranger.viewPriv32, spendPub33: parseStealthMetaAddress(stranger.metaAddress).spendingPubKey }).matched).toBe(false);
  });

  test('fresh one-time addresses differ every time and still recover', () => {
    const agent = PasskiAgent.generate();
    const seed = seedOf(agent);
    const f1 = deriveAppEvmStealthAddress(seed, 'shop.example', { fresh: true });
    const f2 = deriveAppEvmStealthAddress(seed, 'shop.example', { fresh: true });
    expect(f1.fresh).toBe(true);
    expect(f1.stealthAddress).not.toBe(f2.stealthAddress);
    const keys = deriveAgentStealthKeys(seed);
    expect(computeStealthPrivateKey({ ephemeralPubKey: f2.ephemeralPubKey, viewPriv32: keys.viewPriv32, spendPriv32: keys.spendPriv32 }).stealthAddress).toBe(f2.stealthAddress);
  });

  test('appAddresses bundles both, and senders can target any meta-address', () => {
    const agent = PasskiAgent.generate();
    const r = agent.appAddresses('https://example.com');
    expect(r.app).toBe('example.com');
    expect(r.sui).toBe(agent.forApp('example.com').address);
    expect(r.evm.metaAddress).toBe(agent.stealthMetaAddress());
    const other = generateStealthAddressFor(agent.stealthMetaAddress());
    expect(other.stealthAddress).toMatch(/^0x[0-9a-f]{40}$/);
    expect(other.stealthAddress).not.toBe(r.evm.stealthAddress);
  });
});
