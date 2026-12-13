#!/usr/bin/env node
// First Commandment guard: no raw signing key on the Cloudflare Worker, whatever
// it is called (*_PRIVATE_KEY, *_SPONSOR_KEY, *_SIGNER_KEY, *_SEED, ...; see
// key-names.mjs), neither in Worker config nor read as env.X in src/.
// Agents sign via IKA dWallets — never with raw keys baked into Worker secrets/vars.
//
// Exits 1 on any new violation. Legacy violations (being phased out) are
// noted but don't block.

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY_NAME, LEGACY_KEY_NAMES, findKeyRefs } from './key-names.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Legacy keys being phased out live in key-names.mjs (LEGACY_KEY_NAMES). That list never grows.
const LEGACY_ALLOWLIST = LEGACY_KEY_NAMES;

const VIOLATION_RE = new RegExp(`\\b(${KEY_NAME})\\b`, 'g');

function gatherTargets() {
  const targets = [];
  const consider = (p) => {
    if (existsSync(p) && statSync(p).isFile()) targets.push(p);
  };

  // Explicit names
  consider(join(ROOT, 'wrangler.toml'));
  consider(join(ROOT, 'wrangler.jsonc'));
  consider(join(ROOT, '.dev.vars'));

  // Any *.toml or *.jsonc in repo root
  for (const entry of readdirSync(ROOT)) {
    if (entry.endsWith('.toml') || entry.endsWith('.jsonc')) {
      consider(join(ROOT, entry));
    }
  }

  // cf-workers/ tree, if present
  const cfDir = join(ROOT, 'cf-workers');
  if (existsSync(cfDir) && statSync(cfDir).isDirectory()) {
    const walk = (dir) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          if (entry === 'node_modules' || entry === '.git') continue;
          walk(full);
        } else if (
          entry.endsWith('.toml') ||
          entry.endsWith('.jsonc') ||
          entry === '.dev.vars'
        ) {
          targets.push(full);
        }
      }
    };
    walk(cfDir);
  }

  return [...new Set(targets)];
}

function scan(file) {
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  const newViolations = [];
  const legacyHits = [];
  lines.forEach((line, i) => {
    const stripped = line.replace(/\/\/.*$/, '').replace(/#.*$/, '');
    let m;
    VIOLATION_RE.lastIndex = 0;
    while ((m = VIOLATION_RE.exec(stripped)) !== null) {
      const name = m[1];
      const hit = { file, line: i + 1, name, text: line.trim() };
      if (LEGACY_ALLOWLIST.has(name)) legacyHits.push(hit);
      else newViolations.push(hit);
    }
  });
  return { newViolations, legacyHits };
}

// Worker source that reads a signing key from env (every .ts under src/, tests excluded).
function scanSource() {
  const newViolations = [];
  const legacyHits = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) { if (entry !== 'node_modules' && entry !== '__tests__') walk(full); continue; }
      if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
      const text = readFileSync(full, 'utf8');
      for (const h of findKeyRefs(text)) {
        const line = text.slice(0, h.index).split('\n').length;
        const hit = { file: full, line, name: h.name, text: text.split('\n')[line - 1].trim() };
        if (LEGACY_ALLOWLIST.has(h.name)) legacyHits.push(hit);
        else newViolations.push(hit);
      }
    }
  };
  walk(join(ROOT, 'src'));
  return { newViolations, legacyHits };
}

const targets = gatherTargets();
const allNew = [];
const allLegacy = [];
for (const r of [...targets.map(scan), scanSource()]) {
  allNew.push(...r.newViolations);
  allLegacy.push(...r.legacyHits);
}

if (allLegacy.length) {
  console.error(
    `[check-no-private-keys] note: ${allLegacy.length} legacy *_PRIVATE_KEY ref(s) ` +
      `acknowledged (phasing out): ` +
      [...new Set(allLegacy.map((h) => h.name))].join(', '),
  );
}

if (allNew.length) {
  console.error('');
  console.error(
    'FIRST COMMANDMENT VIOLATION — a raw signing key in Worker config or read from env in src/.',
  );
  console.error(
    'Agents sign via IKA dWallets. No raw keys on Cloudflare Workers — ever.',
  );
  console.error('');
  for (const v of allNew) {
    console.error(`  ${v.file}:${v.line}  ${v.name}`);
    console.error(`    > ${v.text}`);
  }
  console.error('');
  console.error(
    'Sign with an IKA dWallet, or have the user\'s own wallet sign and pay. The legacy list',
  );
  console.error('in scripts/key-names.mjs only shrinks.');
  process.exit(1);
}

process.exit(0);
