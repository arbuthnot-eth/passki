import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

// On phones the signed-out menu sits above the pitch. Pinned (position: fixed) it stayed on
// screen while scrolling and covered the headline, the "Get your name" button and the cards.
describe('signed-out sign-in menu on phones', () => {
  test('scrolls away with the page instead of staying pinned over the pitch', () => {
    const mobile = css.match(/@media \(max-width: 900px\) \{\s*\/\* The sign-in menu sits at the top; the pitch follows below it\. \*\/[\s\S]*?\n\}/)?.[0] ?? '';
    expect(mobile).toMatch(/body:not\(\.ski-has-wallet\) \.ski-modal-overlay \{ position: absolute; \}/);
  });
});

describe('page dock on phones, signed out', () => {
  // Floating over the bottom of the screen, the dock covered the "Get your name" button on first load.
  test('sits at the end of the page like a footer instead of floating over the pitch', () => {
    const mobile = css.match(/@media \(max-width: 900px\) \{\s*\/\* The sign-in menu sits at the top; the pitch follows below it\. \*\/[\s\S]*?\n\}/)?.[0] ?? '';
    expect(mobile).toMatch(/body:not\(\.ski-has-wallet\) \.passki-quick-dock \{ position: static;/);
    const shipped = css.match(/@media \(max-width: 900px\) \{\s*\.passki-shipped \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(shipped).toMatch(/body:not\(\.ski-has-wallet\) \.passki-shipped \{ padding-bottom: 24px; \}/);
  });
});
