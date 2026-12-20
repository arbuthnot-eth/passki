import { describe, expect, test } from 'bun:test';
import {
  agentVaultSettingsGroupHtml, parseCoinAmount, fmtCoinAmount, parseDurationMs, fmtDurationMs, parseAddressList,
  agentVaultAgentSnippet, renderAgentVaultRow,
} from './agent-vault-ui.js';
import { parseAgentVaultJson, AGENT_VAULT_USDC } from '../agent-vault.js';

const HEIR = '0x' + '22'.repeat(32);
const VAULT = '0x' + '33'.repeat(32);
const AGENT = '0x' + '44'.repeat(32);
const PAYEE = '0x' + '55'.repeat(32);

describe('Agent Vault settings UI helpers', () => {
  test('parses coin amounts into base units with decimal bounds', () => {
    expect(parseCoinAmount('5', 6)).toBe(5_000_000n);
    expect(parseCoinAmount('0.25', 6)).toBe(250_000n);
    expect(parseCoinAmount('1.5', 9)).toBe(1_500_000_000n);
    expect(() => parseCoinAmount('0.0000001', 6)).toThrow(/decimals/);
    expect(() => parseCoinAmount('0', 6)).toThrow(/greater than 0/);
    expect(() => parseCoinAmount('-1', 6)).toThrow();
    expect(() => parseCoinAmount('abc', 6)).toThrow();
    expect(fmtCoinAmount(1_500_000n, 6)).toBe('1.5');
    expect(fmtCoinAmount(2_000_000_000n, 9)).toBe('2');
  });

  test('parses durations (default hours) and formats them back', () => {
    expect(parseDurationMs('30m')).toBe(1_800_000n);
    expect(parseDurationMs('6h')).toBe(21_600_000n);
    expect(parseDurationMs('2')).toBe(7_200_000n);
    expect(parseDurationMs('7d')).toBe(604_800_000n);
    expect(parseDurationMs('0.5d')).toBe(43_200_000n);
    expect(() => parseDurationMs('0h')).toThrow(/greater than 0/);
    expect(() => parseDurationMs('soon')).toThrow(/duration/);
    expect(fmtDurationMs(604_800_000n)).toBe('7d');
    expect(fmtDurationMs(21_600_000n)).toBe('6h');
    expect(fmtDurationMs(1_800_000n)).toBe('30m');
  });

  test('splits address lists and builds the agent config snippet', () => {
    expect(parseAddressList(PAYEE + ', ' + AGENT + '\n')).toEqual([PAYEE, AGENT]);
    expect(parseAddressList('')).toEqual([]);
    const s = agentVaultAgentSnippet(VAULT, HEIR, null);
    expect(s).toContain('PASSKI_AGENT_VAULT=' + VAULT);
    expect(s).toContain('PASSKI_AGENT_VAULT_HEIR=' + HEIR);
    expect(s).toContain('<passki_alias package id>');
  });

  test('panel html mirrors the SuiPay settings group structure', () => {
    const html = agentVaultSettingsGroupHtml();
    expect(html).toContain('class="wk-settings-group" id="wk-av-group"');
    expect(html).toContain('<span class="wk-settings-group-label">Agent Vaults</span>');
    for (const id of ['wk-av-refresh', 'wk-av-create-alias', 'wk-av-create', 'wk-av-deposit', 'wk-av-reclaim', 'wk-av-reclaim-all', 'wk-av-retire', 'wk-av-sweep', 'wk-av-vaults', 'wk-av-msg', 'wk-av-package']) {
      expect(html).toContain('id="' + id + '"');
    }
    expect(html).toContain('wk-settings-button--primary');
  });

  test('vault row shows status, limits and heir actions', () => {
    const state = parseAgentVaultJson(VAULT, {
      heir_alias: HEIR, agent: AGENT, lease_ms: '21600000', last_beat_ms: '1000', expires_ms: '99999999999999',
      window_ms: '86400000', window_limit: '10000000', per_tx_cap: '1000000', pay_to: { contents: [PAYEE] },
      frozen: true, revoked: false, spend_log: [], balances: { id: HEIR, size: '1' }, cap_count: '0',
    });
    const html = renderAgentVaultRow({ state, balances: [{ coinType: AGENT_VAULT_USDC['sui:mainnet'], amount: 2_500_000n }] }, null, 2000);
    expect(html).toContain('data-vault="' + VAULT + '"');
    expect(html).toContain('frozen');
    expect(html).toContain('2.5 USDC');
    expect(html).toContain('data-av-act="unfreeze"');
    expect(html).toContain('data-av-act="revoke"');
    expect(html).toContain('payTo allowlist');
    const revoked = renderAgentVaultRow({ state: { ...state, revoked: true }, balances: [] }, null, 2000);
    expect(revoked).not.toContain('data-av-act="revoke"');
    expect(revoked).toContain('empty');
  });
});
