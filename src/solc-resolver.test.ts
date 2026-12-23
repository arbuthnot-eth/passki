import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import solc from 'solc';

// solc 0.9 rejects `^0.8.20`. The resolver pragma allows 0.8.20 through 0.9.x.
test('solc compiles OffchainResolver.sol with optimizer and shanghai EVM', () => {
  const source = readFileSync(new URL('../contracts/offchain-resolver/OffchainResolver.sol', import.meta.url), 'utf8');
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity',
    sources: { 'OffchainResolver.sol': { content: source } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'shanghai',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  })));
  const errs = (out.errors || []).filter((e: { severity: string }) => e.severity === 'error');
  expect(errs).toEqual([]);
  expect(out.contracts['OffchainResolver.sol'].OffchainResolver.evm.bytecode.object.length).toBeGreaterThan(0);
});
