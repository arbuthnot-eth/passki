import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildWaapLoginConfig } from './waap.js';

describe('buildWaapLoginConfig', () => {
  it('locks GitHub, Google, Discord, and desktop X to their single social provider', () => {
    expect(buildWaapLoginConfig('github', false)).toEqual({
      config: { styles: { darkMode: true }, authenticationMethods: ['social'], allowedSocials: ['github'] },
      locked: true,
      tag: 'github',
    });
    expect(buildWaapLoginConfig('google', false)).toEqual({
      config: { styles: { darkMode: true }, authenticationMethods: ['social'], allowedSocials: ['google'] },
      locked: true,
      tag: 'google',
    });
    expect(buildWaapLoginConfig('discord', false)).toEqual({
      config: { styles: { darkMode: true }, authenticationMethods: ['social'], allowedSocials: ['discord'] },
      locked: true,
      tag: 'discord',
    });
    expect(buildWaapLoginConfig('twitter', false)).toEqual({
      config: { styles: { darkMode: true }, authenticationMethods: ['social'], allowedSocials: ['twitter'] },
      locked: true,
      tag: 'x',
    });
  });

  it('locks Email and Phone directly without socials', () => {
    expect(buildWaapLoginConfig('email', true)).toEqual({
      config: { styles: { darkMode: true }, authenticationMethods: ['email'], allowedSocials: [] },
      locked: true,
      tag: 'email',
    });
    expect(buildWaapLoginConfig('phone', true)).toEqual({
      config: { styles: { darkMode: true }, authenticationMethods: ['phone'], allowedSocials: [] },
      locked: true,
      tag: 'phone',
    });
  });

  it('falls back to unlocked full picker for X on Android and for generic all', () => {
    const androidX = buildWaapLoginConfig('twitter', true);
    expect(androidX.locked).toBe(false);
    expect(androidX.tag).toBeNull();
    expect(androidX.config.allowedSocials).toEqual(['twitter', 'google', 'discord', 'github']);

    const all = buildWaapLoginConfig('all', false);
    expect(all.locked).toBe(false);
    expect(all.tag).toBeNull();
    expect(all.config.authenticationMethods).toEqual(['social', 'email', 'phone']);
  });
});

describe('WaaP SDK 2 login path', () => {
  it('imports SocialProvider types from @human.tech/waap-sdk and targets production', () => {
    const src = readFileSync(new URL('./waap.ts', import.meta.url), 'utf8');
    expect(src).toContain("from '@human.tech/waap-sdk'");
    expect(src).not.toContain('@human.tech/waap-interface-core');
    expect(src).toContain("environment: 'production'");
    expect(src).not.toContain('useStaging:');
  });
});
