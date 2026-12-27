import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../src/utils/agentVersion.ts');
const tsCode = readFileSync(srcPath, 'utf8');
const { outputText } = ts.transpileModule(tsCode, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
});
const modUrl = `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`;
const av = await import(modUrl);

test('normalizeAgentVersion trims whitespace and leading v/V', () => {
  assert.equal(av.normalizeAgentVersion('v1.9.0'), '1.9.0');
  assert.equal(av.normalizeAgentVersion(' V1.8.3 '), '1.8.3');
  assert.equal(av.normalizeAgentVersion('1.9.0'), '1.9.0');
  assert.equal(av.normalizeAgentVersion(''), null);
  assert.equal(av.normalizeAgentVersion('   '), null);
  assert.equal(av.normalizeAgentVersion(null), null);
});

test('resolveUpstreamAgentVersion falls back cleanly when omitted', () => {
  assert.equal(av.resolveUpstreamAgentVersion(null), av.FALLBACK_UPSTREAM_AGENT_VERSION);
  assert.equal(av.resolveUpstreamAgentVersion(''), av.FALLBACK_UPSTREAM_AGENT_VERSION);
  assert.equal(av.resolveUpstreamAgentVersion('v2.1.0'), '2.1.0');
});

test('isAgentVersionOutdated compares normalized current and upstream versions', () => {
  assert.equal(av.isAgentVersionOutdated('v1.8.0', '1.9.0'), true);
  assert.equal(av.isAgentVersionOutdated('1.9.0', 'v1.9.0'), false);
  assert.equal(av.isAgentVersionOutdated('1.9.0', '1.9.0'), false);
  assert.equal(av.isAgentVersionOutdated(null, '1.9.0'), true);
  assert.equal(av.isAgentVersionOutdated('', '1.9.0'), true);
  assert.equal(av.isAgentVersionOutdated(`v${av.FALLBACK_UPSTREAM_AGENT_VERSION}`, null), false);
  assert.equal(av.isAgentVersionOutdated('v1.9.0', null), true);
});
