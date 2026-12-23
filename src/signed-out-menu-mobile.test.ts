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
