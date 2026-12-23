import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const ui = readFileSync(new URL('./ui.ts', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

// passki.xyz has no X OAuth client, so "Claim with X" could never work there.
describe('Claim with X button', () => {
  test('starts hidden and is shown only when the server says X sign-in is set up', () => {
    expect(ui).toMatch(/<button class="ski-eth-x-btn" id="ski-eth-x-claim" type="button" hidden>/);
    expect(ui).toMatch(/xBtn\.hidden = !st\.xOAuthConfigured/);
    // .ski-eth-x-btn sets display: inline-flex, which beats [hidden] unless this rule exists.
    expect(css).toMatch(/\.ski-eth-x-btn\[hidden\]\s*\{\s*display:\s*none/);
  });
  test('customers are never told to add a server secret', () => {
    expect(ui).not.toContain('add X_CLIENT_ID');
    expect(ui).not.toContain('X OAuth client not configured');
  });
});
