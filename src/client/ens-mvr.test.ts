// Multichain MVR + ENS Universal Name contract registry tests.
//
// Pure parsing / coin-type / calldata tests are hermetic. Resolution
// tests inject a mock fetch + eth_call so they never hit the network.

import { describe, test, expect } from 'bun:test';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionData,
  type Hex,
} from 'viem';
import {
  parseContractIdentifier,
  isLikelyContractIdentifier,
  evmChainIdToCoinType,
  coinTypeToEvmChainId,
  isEnsip11CoinType,
  ENSIP11_COIN,
  EVM_L2_CHAINS,
  SLIP44,
  ensNamehash,
  dnsEncode,
  encodeAddressForCoinType,
  decodeAddressForCoinType,
  encodeBtcScriptPubKey,
  decodeBtcScriptPubKey,
  normalizeSuiAddress,
  encodeSetAddr,
  encodeSetText,
  encodeMulticall,
  buildRegisterContractRecord,
  EXAMPLE_REGISTER_INPUT,
  EXAMPLE_SUI_PACKAGE_ID,
  EXAMPLE_ENS_NAME,
  ENS_PUBLIC_RESOLVER,
  ENS_UNIVERSAL_RESOLVER,
  resolveMvrName,
  resolveMvrNamesBulk,
  resolveMultichainContract,
  resolveEnsAddr,
  isSafeCcipGatewayUrl,
  ccipLookup,
  MVR_ENDPOINTS,
} from './ens-mvr.js';

const PUBLIC_RESOLVER_ABI = [
  {
    name: 'setAddr',
    type: 'function',
    inputs: [
      { name: 'node', type: 'bytes32' },
      { name: 'coinType', type: 'uint256' },
      { name: 'a', type: 'bytes' },
    ],
    outputs: [],
    stateMutability: 'nonpayable',
  },
  {
    name: 'setText',
    type: 'function',
    inputs: [
      { name: 'node', type: 'bytes32' },
      { name: 'key', type: 'string' },
      { name: 'value', type: 'string' },
    ],
    outputs: [],
    stateMutability: 'nonpayable',
  },
  {
    name: 'multicall',
    type: 'function',
    inputs: [{ name: 'data', type: 'bytes[]' }],
    outputs: [{ name: 'results', type: 'bytes[]' }],
    stateMutability: 'nonpayable',
  },
] as const;

// ─── Parsing ─────────────────────────────────────────────────────────

describe('parseContractIdentifier', () => {
  test('@org/pkg', () => {
    const p = parseContractIdentifier('@deepbook/core');
    expect(p.kind).toBe('mvr');
    expect(p.org).toBe('deepbook');
    expect(p.package).toBe('core');
    expect(p.version).toBeNull();
    expect(p.mvrName).toBe('@deepbook/core');
    expect(p.mvrAltName).toBe('deepbook.sui/core');
    expect(p.ensName).toBe('core.deepbook.eth');
  });

  test('@org/pkg/2 versioned form', () => {
    const p = parseContractIdentifier('@deepbook/core/2');
    expect(p.kind).toBe('mvr');
    expect(p.version).toBe(2);
    expect(p.mvrName).toBe('@deepbook/core/2');
    expect(p.mvrAltName).toBe('deepbook.sui/core/2');
    expect(p.ensName).toBe('core.deepbook.eth');
  });

  test('@org/pkg/v2 is canonicalized to @org/pkg/2', () => {
    const p = parseContractIdentifier('@MyOrg/My_Pkg/v2');
    expect(p.kind).toBe('mvr');
    expect(p.org).toBe('myorg');
    expect(p.package).toBe('my_pkg');
    expect(p.version).toBe(2);
    expect(p.mvrName).toBe('@myorg/my_pkg/2');
    expect(p.ensName).toBe('my-pkg.myorg.eth');
  });

  test('org.sui/pkg and org.sui/pkg/1', () => {
    const a = parseContractIdentifier('deepbook.sui/core');
    expect(a.kind).toBe('mvr');
    expect(a.mvrName).toBe('@deepbook/core');
    expect(a.ensName).toBe('core.deepbook.eth');
    const b = parseContractIdentifier('deepbook.sui/core/1');
    expect(b.version).toBe(1);
    expect(b.mvrName).toBe('@deepbook/core/1');
  });

  test('pkg.org.eth derives the MVR name', () => {
    const p = parseContractIdentifier('core.deepbook.eth');
    expect(p.kind).toBe('ens');
    expect(p.org).toBe('deepbook');
    expect(p.package).toBe('core');
    expect(p.ensName).toBe('core.deepbook.eth');
    expect(p.mvrName).toBe('@deepbook/core');
    expect(p.mvrAltName).toBe('deepbook.sui/core');
  });

  test('org.eth has no package label', () => {
    const p = parseContractIdentifier('whelm.eth');
    expect(p.kind).toBe('ens');
    expect(p.org).toBe('whelm');
    expect(p.package).toBeNull();
    expect(p.ensName).toBe('whelm.eth');
    expect(p.mvrName).toBeNull();
  });

  test('normalizes mixed-case ENS names', () => {
    expect(parseContractIdentifier('Personal-Vault.Whelm.ETH').ensName).toBe('personal-vault.whelm.eth');
  });

  test('rejects empty and malformed identifiers', () => {
    expect(() => parseContractIdentifier('')).toThrow(/empty/);
    expect(() => parseContractIdentifier('   ')).toThrow(/empty/);
    expect(() => parseContractIdentifier('not a name')).toThrow(/unrecognized/);
    expect(() => parseContractIdentifier('@nodash')).toThrow(/unrecognized/);
    expect(() => parseContractIdentifier('.eth')).toThrow();
    expect(isLikelyContractIdentifier('@org/pkg')).toBe(true);
    expect(isLikelyContractIdentifier('pkg.org.eth')).toBe(true);
    expect(isLikelyContractIdentifier('???')).toBe(false);
  });
});

// ─── ENSIP-9 / ENSIP-11 coin types ───────────────────────────────────

describe('ENSIP-9 / ENSIP-11 coin types', () => {
  test('SLIP-44 constants', () => {
    expect(SLIP44.BTC).toBe(0);
    expect(SLIP44.ETH).toBe(60);
    expect(SLIP44.SOL).toBe(501);
    expect(SLIP44.SUI).toBe(784);
  });

  test('ENSIP-11 is 0x80000000 | chainId (unsigned)', () => {
    expect(evmChainIdToCoinType(EVM_L2_CHAINS.base)).toBe(2147492101);
    expect(evmChainIdToCoinType(EVM_L2_CHAINS.arbitrum)).toBe(2147525809);
    expect(evmChainIdToCoinType(EVM_L2_CHAINS.optimism)).toBe(2147483658);
    expect(evmChainIdToCoinType(EVM_L2_CHAINS.polygon)).toBe(2147483785);
    expect(ENSIP11_COIN.base).toBe(2147492101);
    expect(ENSIP11_COIN.arbitrum).toBe(2147525809);
    expect(ENSIP11_COIN.optimism).toBe(2147483658);
    expect(ENSIP11_COIN.polygon).toBe(2147483785);
  });

  test('coin type round-trips back to the chain id', () => {
    for (const [name, id] of Object.entries(EVM_L2_CHAINS)) {
      const coin = evmChainIdToCoinType(id);
      expect(isEnsip11CoinType(coin)).toBe(true);
      expect(coinTypeToEvmChainId(coin)).toBe(id);
      expect(coin).toBeGreaterThanOrEqual(0x80000000);
      void name;
    }
    expect(isEnsip11CoinType(SLIP44.ETH)).toBe(false);
    expect(isEnsip11CoinType(SLIP44.SUI)).toBe(false);
    expect(() => coinTypeToEvmChainId(60)).toThrow(/not an ENSIP-11/);
    expect(() => evmChainIdToCoinType(-1)).toThrow(/invalid/);
  });

  test('chain id 1 (Ethereum) is an ENSIP-11 coin type, distinct from SLIP-44 60', () => {
    const ensip11Eth = evmChainIdToCoinType(1);
    expect(ensip11Eth).toBe((0x80000000 | 1) >>> 0);
    expect(ensip11Eth).not.toBe(SLIP44.ETH);
  });
});

// ─── namehash / DNS encode ───────────────────────────────────────────

describe('ensNamehash + dnsEncode', () => {
  test('namehash(eth) matches the well-known EIP-137 vector', () => {
    expect(ensNamehash('eth')).toBe(
      '0x93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae',
    );
  });

  test('namehash is case-insensitive after normalize', () => {
    expect(ensNamehash('vitalik.eth')).toBe(ensNamehash('Vitalik.ETH'));
    expect(ensNamehash('personal-vault.whelm.eth')).toMatch(/^0x[0-9a-f]{64}$/);
  });

  test('dnsEncode writes RFC-1035 length-prefixed labels', () => {
    // 0x03 "eth" 0x00
    expect(dnsEncode('eth')).toBe('0x0365746800');
    // 0x03 "org" 0x03 "eth" 0x00
    const encoded = dnsEncode('org.eth');
    expect(encoded.startsWith('0x036f72670365746800') || encoded === '0x036f72670365746800').toBe(true);
    expect(dnsEncode('pkg.org.eth').endsWith('036f72670365746800')).toBe(true);
  });
});

// ─── Address encode / decode ─────────────────────────────────────────

describe('address encode/decode per coin type', () => {
  const SUI = EXAMPLE_SUI_PACKAGE_ID;
  const ETH = '0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63';
  // 32-byte ed25519 pubkey in base58 (well-formed, not a live program).
  const SOL = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

  test('Sui 784 pads and round-trips 32-byte package IDs', () => {
    expect(normalizeSuiAddress('0xd101')).toBe('0x' + '0'.repeat(60) + 'd101');
    const encoded = encodeAddressForCoinType(SLIP44.SUI, SUI);
    expect(encoded).toBe(SUI);
    expect(decodeAddressForCoinType(SLIP44.SUI, encoded)).toBe(SUI);
  });

  test('EVM 60 and ENSIP-11 L2s store 20-byte checksummed addresses', () => {
    const encoded = encodeAddressForCoinType(SLIP44.ETH, ETH);
    expect(encoded.length).toBe(42);
    expect(decodeAddressForCoinType(SLIP44.ETH, encoded)).toBe(ETH);
    expect(decodeAddressForCoinType(ENSIP11_COIN.base, encoded)).toBe(ETH);
    expect(decodeAddressForCoinType(ENSIP11_COIN.arbitrum, encoded)).toBe(ETH);
  });

  test('Solana 501 stores the raw 32-byte pubkey as base58', () => {
    const encoded = encodeAddressForCoinType(SLIP44.SOL, SOL);
    expect(encoded.startsWith('0x')).toBe(true);
    expect((encoded.length - 2) / 2).toBe(32);
    expect(decodeAddressForCoinType(SLIP44.SOL, encoded)).toBe(SOL);
  });

  test('Bitcoin 0 encodes P2WPKH / P2TR / P2PKH as scriptPubKey', () => {
    // A well-known P2WPKH: Satoshi Square (example from BIP-173).
    const p2wpkh = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
    const script = encodeBtcScriptPubKey(p2wpkh);
    expect(script[0]).toBe(0x00);
    expect(script[1]).toBe(0x14);
    expect(script.length).toBe(22);
    expect(decodeBtcScriptPubKey(script)).toBe(p2wpkh);
    expect(decodeAddressForCoinType(SLIP44.BTC, encodeAddressForCoinType(SLIP44.BTC, p2wpkh))).toBe(p2wpkh);
  });

  test('empty / zero bytes decode to null', () => {
    expect(decodeAddressForCoinType(SLIP44.ETH, '0x')).toBeNull();
    expect(decodeAddressForCoinType(SLIP44.ETH, ('0x' + '00'.repeat(20)) as `0x${string}`)).toBeNull();
    expect(decodeAddressForCoinType(SLIP44.SUI, ('0x' + '00'.repeat(32)) as `0x${string}`)).toBeNull();
  });
});

// ─── Register multicall calldata ─────────────────────────────────────

describe('buildRegisterContractRecord multicall', () => {
  test('prefilled personal_vault example emits setAddr(784) + setText keys', () => {
    const payload = buildRegisterContractRecord(EXAMPLE_REGISTER_INPUT);
    expect(payload.ensName).toBe(EXAMPLE_ENS_NAME);
    expect(payload.to).toBe(ENS_PUBLIC_RESOLVER);
    expect(payload.node).toBe(ensNamehash(EXAMPLE_ENS_NAME));
    expect(payload.data.startsWith('0x')).toBe(true);

    const decoded = decodeFunctionData({ abi: PUBLIC_RESOLVER_ABI, data: payload.data });
    expect(decoded.functionName).toBe('multicall');
    const inner = decoded.args[0] as Hex[];
    expect(inner.length).toBe(payload.calls.length);
    expect(inner.length).toBeGreaterThanOrEqual(3); // sui addr + version + git + mvr.sui

    const setAddr = payload.calls.filter((c) => c.method === 'setAddr');
    const setText = payload.calls.filter((c) => c.method === 'setText');
    expect(setAddr.some((c) => c.coinType === SLIP44.SUI)).toBe(true);
    expect(setText.map((c) => c.key).sort()).toEqual(['mvr.git', 'mvr.sui', 'mvr.version'].sort());

    const suiCall = decodeFunctionData({
      abi: PUBLIC_RESOLVER_ABI,
      data: setAddr.find((c) => c.coinType === SLIP44.SUI)!.calldata,
    });
    expect(suiCall.functionName).toBe('setAddr');
    expect(suiCall.args[0]).toBe(payload.node);
    expect(suiCall.args[1]).toBe(BigInt(SLIP44.SUI));
    expect(decodeAddressForCoinType(SLIP44.SUI, suiCall.args[2] as Hex)).toBe(EXAMPLE_SUI_PACKAGE_ID);
  });

  test('multichain payload includes ENSIP-11 L2 coin types + Solana 501 + BTC 0', () => {
    const payload = buildRegisterContractRecord({
      ensName: 'pkg.org.eth',
      suiPackageId: EXAMPLE_SUI_PACKAGE_ID,
      evm: {
        eth: '0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63',
        base: '0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63',
        arbitrum: '0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63',
        optimism: '0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63',
        polygon: '0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63',
      },
      solanaProgramId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      btcAddress: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
      texts: { version: '3', abi: 'bafyabi', idl: 'bafyidl', walrus: 'blob123', git: 'https://github.com/org/pkg' },
    });

    const coins = payload.calls.filter((c) => c.method === 'setAddr').map((c) => c.coinType);
    expect(coins).toContain(SLIP44.SUI);
    expect(coins).toContain(SLIP44.ETH);
    expect(coins).toContain(ENSIP11_COIN.base);
    expect(coins).toContain(ENSIP11_COIN.arbitrum);
    expect(coins).toContain(ENSIP11_COIN.optimism);
    expect(coins).toContain(ENSIP11_COIN.polygon);
    expect(coins).toContain(SLIP44.SOL);
    expect(coins).toContain(SLIP44.BTC);

    const keys = payload.calls.filter((c) => c.method === 'setText').map((c) => c.key);
    expect(keys).toEqual(expect.arrayContaining(['mvr.version', 'mvr.abi', 'mvr.idl', 'mvr.walrus', 'mvr.git', 'mvr.sui']));

    const decoded = decodeFunctionData({ abi: PUBLIC_RESOLVER_ABI, data: payload.data });
    expect(decoded.functionName).toBe('multicall');
    expect((decoded.args[0] as Hex[]).length).toBe(payload.calls.length);
  });

  test('encodeSetAddr / encodeSetText / encodeMulticall are ABI-faithful', () => {
    const node = ensNamehash('pkg.org.eth');
    const setAddr = encodeSetAddr(node, SLIP44.SUI, EXAMPLE_SUI_PACKAGE_ID);
    const setText = encodeSetText(node, 'mvr.version', '1');
    const multi = encodeMulticall([setAddr, setText]);
    expect(decodeFunctionData({ abi: PUBLIC_RESOLVER_ABI, data: setAddr }).functionName).toBe('setAddr');
    expect(decodeFunctionData({ abi: PUBLIC_RESOLVER_ABI, data: setText }).args[1]).toBe('mvr.version');
    expect(decodeFunctionData({ abi: PUBLIC_RESOLVER_ABI, data: multi }).functionName).toBe('multicall');
  });

  test('rejects an empty record set', () => {
    expect(() => buildRegisterContractRecord({ ensName: 'pkg.org.eth' })).toThrow(/no records/);
  });
});

// ─── Mocked MVR + ENS resolution ─────────────────────────────────────

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function encodeResolveReturn(inner: Hex, resolver = ENS_UNIVERSAL_RESOLVER): Hex {
  return encodeAbiParameters([{ type: 'bytes' }, { type: 'address' }], [inner, resolver]);
}

describe('mocked MVR + ENS resolution', () => {
  test('resolveMvrName hits the official GET /v1/resolution/@org/pkg path', async () => {
    const calls: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === `${MVR_ENDPOINTS.mainnet}/v1/resolution/%40deepbook/core`) {
        return jsonResponse({ package_id: '0xbca0cefe720330e7bb4f2283438b68de6a0e656688db4ac90d61e71fe6151fe8' });
      }
      return jsonResponse({}, 404);
    };
    const r = await resolveMvrName('@deepbook/core', { fetch: fetcher });
    expect(r?.packageId).toBe('0xbca0cefe720330e7bb4f2283438b68de6a0e656688db4ac90d61e71fe6151fe8');
    expect(r?.network).toBe('mainnet');
    expect(calls[0]).toContain('/v1/resolution/%40deepbook/core');
  });

  test('resolveMvrName versioned path and 404 → null', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/resolution/%40deepbook/core/1')) {
        return jsonResponse({ package_id: '0x2c8d603bc51326b8c13cef9dd07031a408a48dddb541963357661df5d3204809' });
      }
      return jsonResponse({}, 404);
    };
    const hit = await resolveMvrName('@deepbook/core/1', { fetch: fetcher });
    expect(hit?.packageId).toBe('0x2c8d603bc51326b8c13cef9dd07031a408a48dddb541963357661df5d3204809');
    expect(await resolveMvrName('@missing/pkg', { fetch: fetcher })).toBeNull();
  });

  test('resolveMvrNamesBulk posts {names} and maps package_id', async () => {
    const fetcher: typeof fetch = async (input, init) => {
      expect(String(input)).toBe(`${MVR_ENDPOINTS.mainnet}/v1/resolution/bulk`);
      expect(init?.method).toBe('POST');
      const body = JSON.parse(String(init?.body));
      expect(body.names).toEqual(['@deepbook/core', '@deepbook/core/1']);
      return jsonResponse({
        resolution: {
          '@deepbook/core': { package_id: '0x' + 'aa'.repeat(32) },
          '@deepbook/core/1': { package_id: '0x' + 'bb'.repeat(32) },
        },
      });
    };
    const map = await resolveMvrNamesBulk(['@deepbook/core', '@deepbook/core/1'], { fetch: fetcher });
    expect(map.get('@deepbook/core')).toBe('0x' + 'aa'.repeat(32));
    expect(map.get('@deepbook/core/1')).toBe('0x' + 'bb'.repeat(32));
  });

  test('resolveMultichainContract merges MVR Sui + ENS 60/501/784/L2 + text records', async () => {
    const mvrId = '0x' + '11'.repeat(32);
    const evm = '0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63';
    const sol = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

    const fetcher: typeof fetch = async (input) => {
      let parsed: URL;
      try {
        parsed = new URL(String(input));
      } catch {
        return jsonResponse({}, 404);
      }
      const isMainnet = parsed.hostname === new URL(MVR_ENDPOINTS.mainnet).hostname;
      const isTestnet = parsed.hostname === new URL(MVR_ENDPOINTS.testnet).hostname;
      const isResolution = parsed.pathname.includes('%40org/pkg') && !parsed.pathname.endsWith('/bulk') && !parsed.pathname.includes('/bulk/');
      if ((isMainnet || isTestnet) && isResolution) {
        if (isTestnet) return jsonResponse({}, 404);
        return jsonResponse({ package_id: mvrId });
      }
      return jsonResponse({}, 404);
    };

    const ethCall = async (_to: string, data: Hex): Promise<Hex> => {
      // Inspect the inner selector packed into resolve(bytes,bytes).
      // Easier path: decode the outer resolve and then the inner call.
      const resolveAbi = [{
        name: 'resolve',
        type: 'function',
        inputs: [{ name: 'name', type: 'bytes' }, { name: 'data', type: 'bytes' }],
        outputs: [{ name: 'result', type: 'bytes' }, { name: 'resolver', type: 'address' }],
        stateMutability: 'view',
      }] as const;
      const decoded = decodeFunctionData({ abi: resolveAbi, data });
      const inner = decoded.args[1] as Hex;
      const sel = inner.slice(0, 10).toLowerCase();

      if (sel === '0xf1cb7e06') { // addr(bytes32,uint256)
        const addrAbi = [{
          name: 'addr',
          type: 'function',
          inputs: [{ name: 'node', type: 'bytes32' }, { name: 'coinType', type: 'uint256' }],
          outputs: [{ name: '', type: 'bytes' }],
          stateMutability: 'view',
        }] as const;
        const args = decodeFunctionData({ abi: addrAbi, data: inner });
        const coin = Number(args.args[1]);
        let encoded: Hex = '0x';
        if (coin === SLIP44.ETH || isEnsip11CoinType(coin)) encoded = evm as Hex;
        else if (coin === SLIP44.SOL) encoded = encodeAddressForCoinType(SLIP44.SOL, sol);
        else if (coin === SLIP44.SUI) encoded = '0x' + '22'.repeat(32) as Hex; // disagrees with MVR
        else encoded = '0x';
        const innerReturn = encodeAbiParameters([{ type: 'bytes' }], [encoded]);
        return encodeResolveReturn(innerReturn);
      }

      if (sel === '0x59d1d43c') { // text(bytes32,string)
        const textAbi = [{
          name: 'text',
          type: 'function',
          inputs: [{ name: 'node', type: 'bytes32' }, { name: 'key', type: 'string' }],
          outputs: [{ name: '', type: 'string' }],
          stateMutability: 'view',
        }] as const;
        const args = decodeFunctionData({ abi: textAbi, data: inner });
        const key = args.args[1] as string;
        const value = key === 'mvr.version' ? '7'
          : key === 'mvr.walrus' ? 'blobxyz'
          : key === 'mvr.git' ? 'https://github.com/org/pkg'
          : '';
        const innerReturn = encodeAbiParameters([{ type: 'string' }], [value]);
        return encodeResolveReturn(innerReturn);
      }

      return encodeResolveReturn('0x');
    };

    const resolved = await resolveMultichainContract('@org/pkg', {
      fetch: fetcher,
      ethCall,
      tryBothMvrNetworks: true,
    });

    expect(resolved.parsed.ensName).toBe('pkg.org.eth');
    expect(resolved.mvrName).toBe('@org/pkg');
    expect(resolved.addresses.sui?.address).toBe(mvrId);
    expect(resolved.addresses.sui?.source).toBe('mvr');
    expect(resolved.addresses.eth?.address).toBe(evm);
    expect(resolved.addresses.base?.address).toBe(evm);
    expect(resolved.addresses.sol?.address).toBe(sol);
    expect(resolved.suiAlternates.some((a) => a.source === 'ens' && a.address === '0x' + '22'.repeat(32))).toBe(true);
    expect(resolved.texts['mvr.version']).toBe('7');
    expect(resolved.texts['mvr.walrus']).toBe('blobxyz');
    expect(resolved.version).toBe('7');
  });

  test('ENS-only identifier falls back to coin type 784 then mvr.sui text', async () => {
    const fetcher: typeof fetch = async () => jsonResponse({}, 404);
    const ethCall = async (_to: string, data: Hex): Promise<Hex> => {
      const resolveAbi = [{
        name: 'resolve',
        type: 'function',
        inputs: [{ name: 'name', type: 'bytes' }, { name: 'data', type: 'bytes' }],
        outputs: [{ name: 'result', type: 'bytes' }, { name: 'resolver', type: 'address' }],
        stateMutability: 'view',
      }] as const;
      const inner = decodeFunctionData({ abi: resolveAbi, data }).args[1] as Hex;
      const sel = inner.slice(0, 10).toLowerCase();
      if (sel === '0x59d1d43c') {
        const textAbi = [{
          name: 'text',
          type: 'function',
          inputs: [{ name: 'node', type: 'bytes32' }, { name: 'key', type: 'string' }],
          outputs: [{ name: '', type: 'string' }],
          stateMutability: 'view',
        }] as const;
        const key = decodeFunctionData({ abi: textAbi, data: inner }).args[1] as string;
        const value = key === 'mvr.sui' ? EXAMPLE_SUI_PACKAGE_ID : '';
        return encodeResolveReturn(encodeAbiParameters([{ type: 'string' }], [value]));
      }
      // No addr records.
      return encodeResolveReturn(encodeAbiParameters([{ type: 'bytes' }], ['0x']));
    };

    const resolved = await resolveMultichainContract('pkg.org.eth', { fetch: fetcher, ethCall, network: 'mainnet' });
    expect(resolved.addresses.sui?.address).toBe(EXAMPLE_SUI_PACKAGE_ID);
    expect(resolved.addresses.sui?.source).toBe('ens-text');
  });
});

// ─── Address validation edge cases ───────────────────────────────────

describe('address validation edge cases', () => {
  test('rejects malformed Sui, EVM, Solana, and Bitcoin addresses', () => {
    expect(() => normalizeSuiAddress('0xzz')).toThrow(/invalid Sui/);
    expect(() => normalizeSuiAddress('0x' + 'aa'.repeat(33))).toThrow(/invalid Sui/);
    expect(() => encodeAddressForCoinType(SLIP44.ETH, '0x1234')).toThrow(/invalid EVM/);
    expect(() => encodeAddressForCoinType(SLIP44.SOL, 'short')).toThrow();
    expect(() => encodeAddressForCoinType(SLIP44.BTC, 'not-a-btc-address')).toThrow(/unrecognized Bitcoin/);
    expect(() => encodeAddressForCoinType(999, '0x1234')).toThrow(/unsupported coin type/);
  });

  test('P2PKH and P2TR Bitcoin scriptPubKeys round-trip', () => {
    const p2pkh = '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH';
    const p2pkhScript = encodeBtcScriptPubKey(p2pkh);
    expect(p2pkhScript[0]).toBe(0x76);
    expect(decodeBtcScriptPubKey(p2pkhScript)).toBe(p2pkh);

    const p2tr = 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0';
    const p2trScript = encodeBtcScriptPubKey(p2tr);
    expect(p2trScript[0]).toBe(0x51);
    expect(p2trScript[1]).toBe(0x20);
    expect(decodeBtcScriptPubKey(p2trScript)).toBe(p2tr);
  });
});

// ─── Homoglyph / UTS-46 ──────────────────────────────────────────────

describe('ENS identifier anti-spoofing', () => {
  test('Cyrillic homoglyph labels do not collide with the ASCII name', () => {
    const spoof = 'аlice.eth'; // Cyrillic а (U+0430)
    const ascii = 'alice.eth';
    expect(parseContractIdentifier(ascii).ensName).toBe('alice.eth');
    let parsed: ReturnType<typeof parseContractIdentifier> | null = null;
    let threw = false;
    try {
      parsed = parseContractIdentifier(spoof);
    } catch {
      threw = true;
    }
    if (threw) {
      expect(isLikelyContractIdentifier(spoof)).toBe(false);
    } else {
      expect(parsed!.ensName).not.toBe(ascii);
      expect(parsed!.ensName).toMatch(/^xn--/i);
    }
  });

  test('empty labels and overlong labels are rejected', () => {
    expect(() => parseContractIdentifier('foo..eth')).toThrow();
    expect(() => parseContractIdentifier(`${'a'.repeat(64)}.eth`)).toThrow(/invalid ENS label/);
  });
});

// ─── MVR path canonicalization ───────────────────────────────────────

describe('MVR path canonicalization', () => {
  test('resolveMvrName rejects path-traversal and non-MVR identifiers', async () => {
    const fetcher: typeof fetch = async () => {
      throw new Error('fetch should not be called');
    };
    await expect(resolveMvrName('../../evil', { fetch: fetcher })).rejects.toThrow();
    await expect(resolveMvrName('whelm.eth', { fetch: fetcher })).rejects.toThrow(/not an MVR package name/);
    await expect(resolveMvrName('@org/pkg/../../../etc', { fetch: fetcher })).rejects.toThrow();
  });

  test('resolveMvrName canonicalizes org.sui/pkg onto the official @org/pkg path', async () => {
    const urls: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      urls.push(String(input));
      return jsonResponse({ package_id: '0x' + 'ab'.repeat(32) });
    };
    const r = await resolveMvrName('DeepBook.sui/core', { fetch: fetcher });
    expect(r?.packageId).toBe('0x' + 'ab'.repeat(32));
    expect(urls).toEqual([`${MVR_ENDPOINTS.mainnet}/v1/resolution/%40deepbook/core`]);
  });

  test('resolveMvrNamesBulk canonicalizes aliases and indexes both keys', async () => {
    const fetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.names).toEqual(['@deepbook/core']);
      return jsonResponse({
        resolution: { '@deepbook/core': { package_id: '0x' + 'cd'.repeat(32) } },
      });
    };
    const map = await resolveMvrNamesBulk(['deepbook.sui/core'], { fetch: fetcher });
    expect(map.get('@deepbook/core')).toBe('0x' + 'cd'.repeat(32));
    expect(map.get('deepbook.sui/core')).toBe('0x' + 'cd'.repeat(32));
  });

  test('resolveMvrNamesBulk returns an empty map for an empty input', async () => {
    const map = await resolveMvrNamesBulk([], { fetch: async () => { throw new Error('no fetch'); } });
    expect(map.size).toBe(0);
  });
});

// ─── ERC-3668 CCIP-Read ──────────────────────────────────────────────

const OFFCHAIN_LOOKUP_ABI = [
  {
    type: 'error',
    name: 'OffchainLookup',
    inputs: [
      { name: 'sender', type: 'address' },
      { name: 'urls', type: 'string[]' },
      { name: 'callData', type: 'bytes' },
      { name: 'callbackFunction', type: 'bytes4' },
      { name: 'extraData', type: 'bytes' },
    ],
  },
] as const;

function offchainRevert(args: {
  sender?: `0x${string}`;
  urls: string[];
  callData?: Hex;
  callbackFunction?: Hex;
  extraData?: Hex;
}): Hex {
  return encodeErrorResult({
    abi: OFFCHAIN_LOOKUP_ABI,
    errorName: 'OffchainLookup',
    args: [
      args.sender ?? ENS_UNIVERSAL_RESOLVER,
      args.urls,
      args.callData ?? '0x11',
      args.callbackFunction ?? '0xabcdef01',
      args.extraData ?? '0x22',
    ],
  });
}

describe('isSafeCcipGatewayUrl', () => {
  test('accepts https DNS hosts, including {sender}/{data} templates', () => {
    expect(isSafeCcipGatewayUrl('https://ccip.passki.xyz/{sender}/{data}')).toBe(true);
    expect(isSafeCcipGatewayUrl('https://gateway.example.com/ccip')).toBe(true);
  });

  test('rejects http, credentials, localhost, IP literals, and odd schemes', () => {
    expect(isSafeCcipGatewayUrl('http://gateway.example.com/{data}')).toBe(false);
    expect(isSafeCcipGatewayUrl('https://user:pass@gateway.example.com/{data}')).toBe(false);
    expect(isSafeCcipGatewayUrl('https://127.0.0.1/{data}')).toBe(false);
    expect(isSafeCcipGatewayUrl('https://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(isSafeCcipGatewayUrl('https://localhost/{data}')).toBe(false);
    expect(isSafeCcipGatewayUrl('https://foo.localhost/{data}')).toBe(false);
    expect(isSafeCcipGatewayUrl('https://gateway.internal/{data}')).toBe(false);
    expect(isSafeCcipGatewayUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeCcipGatewayUrl('ftp://gateway.example.com')).toBe(false);
    expect(isSafeCcipGatewayUrl('')).toBe(false);
    expect(isSafeCcipGatewayUrl('not a url')).toBe(false);
  });
});

describe('ERC-3668 CCIP-Read', () => {
  const evm = '0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63';
  const callbackSel = '0xabcdef01' as Hex;

  test('follows an HTTPS {data} gateway and returns the addr', async () => {
    const fetched: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      fetched.push(String(input));
      return jsonResponse({ data: '0x9999' });
    };
    const ethCall = async (_to: string, data: Hex): Promise<Hex> => {
      if (data.startsWith(callbackSel)) {
        return encodeResolveReturn(encodeAbiParameters([{ type: 'bytes' }], [evm as Hex]));
      }
      const err = new Error('OffchainLookup') as Error & { data: Hex };
      err.data = offchainRevert({
        urls: ['https://ccip.example/{sender}/{data}'],
        callbackFunction: callbackSel,
      });
      throw err;
    };

    const r = await resolveEnsAddr('pkg.org.eth', SLIP44.ETH, { fetch: fetcher, ethCall });
    expect(r.address).toBe(evm);
    expect(fetched).toHaveLength(1);
    expect(fetched[0].startsWith('https://ccip.example/')).toBe(true);
    const parsed = new URL(fetched[0]);
    expect(parsed.hostname).toBe('ccip.example');
    expect(parsed.protocol).toBe('https:');
  });

  test('skips http and loopback URLs, then uses the next https gateway', async () => {
    const fetched: Array<{ url: string; method?: string }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      fetched.push({ url: String(input), method: init?.method });
      return jsonResponse({ data: '0x9999' });
    };
    const ethCall = async (_to: string, data: Hex): Promise<Hex> => {
      if (data.startsWith(callbackSel)) {
        return encodeResolveReturn(encodeAbiParameters([{ type: 'bytes' }], [evm as Hex]));
      }
      const err = new Error('OffchainLookup') as Error & { data: Hex };
      err.data = offchainRevert({
        urls: [
          'http://insecure.example/{data}',
          'https://127.0.0.1/{data}',
          'https://ccip.example/lookup',
        ],
        callbackFunction: callbackSel,
      });
      throw err;
    };

    const r = await resolveEnsAddr('pkg.org.eth', SLIP44.ETH, { fetch: fetcher, ethCall });
    expect(r.address).toBe(evm);
    expect(fetched).toEqual([{ url: 'https://ccip.example/lookup', method: 'POST' }]);
  });

  test('rejects OffchainLookup whose sender does not match the resolver', async () => {
    const fetcher: typeof fetch = async () => {
      throw new Error('fetch should not be called');
    };
    await expect(ccipLookup(
      offchainRevert({
        sender: '0x0000000000000000000000000000000000000123',
        urls: ['https://ccip.example/{data}'],
      }),
      ENS_UNIVERSAL_RESOLVER,
      fetcher,
      async () => '0x',
    )).rejects.toThrow(/sender does not match/);
  });

  test('enforces the CCIP-Read hop limit', async () => {
    const revert = offchainRevert({ urls: ['https://ccip.example/{data}'] });
    const fetcher: typeof fetch = async () => jsonResponse({ data: '0x9999' });
    const ethCall = async (): Promise<Hex> => {
      const err = new Error('OffchainLookup') as Error & { data: Hex };
      err.data = revert;
      throw err;
    };
    await expect(ccipLookup(revert, ENS_UNIVERSAL_RESOLVER, fetcher, ethCall)).rejects.toThrow(/hop limit/);
  });

  test('fails over when the first https gateway returns an error', async () => {
    const fetched: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      fetched.push(url);
      if (new URL(url).hostname === 'bad-gateway.example') return jsonResponse({}, 500);
      return jsonResponse({ data: '0x9999' });
    };
    const ethCall = async (_to: string, data: Hex): Promise<Hex> => {
      if (data.startsWith(callbackSel)) {
        return encodeResolveReturn(encodeAbiParameters([{ type: 'bytes' }], [evm as Hex]));
      }
      const err = new Error('OffchainLookup') as Error & { data: Hex };
      err.data = offchainRevert({
        urls: ['https://bad-gateway.example/{data}', 'https://ok-gateway.example/{data}'],
        callbackFunction: callbackSel,
      });
      throw err;
    };
    const r = await resolveEnsAddr('pkg.org.eth', SLIP44.ETH, { fetch: fetcher, ethCall });
    expect(r.address).toBe(evm);
    expect(fetched.some((u) => new URL(u).hostname === 'bad-gateway.example')).toBe(true);
    expect(fetched.some((u) => new URL(u).hostname === 'ok-gateway.example')).toBe(true);
  });
});

// Keep encodeFunctionData imported for symmetry with the production module.
void encodeFunctionData;
