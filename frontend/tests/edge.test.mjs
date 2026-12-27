import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../src/utils/edge.ts');
const tsCode = readFileSync(srcPath, 'utf8');
const { outputText } = ts.transpileModule(tsCode, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
});
const modUrl = `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`;
const edge = await import(modUrl);

test('inferEdgeRegionFromCountry maps known countries to 5 fixed regions', () => {
  assert.equal(edge.inferEdgeRegionFromCountry('JP'), 'jp');
  assert.equal(edge.inferEdgeRegionFromCountry('hk'), 'hk');
  assert.equal(edge.inferEdgeRegionFromCountry('US'), 'us');
  assert.equal(edge.inferEdgeRegionFromCountry('CA'), 'us');
  assert.equal(edge.inferEdgeRegionFromCountry('DE'), 'eu');
  assert.equal(edge.inferEdgeRegionFromCountry('GB'), 'eu');
  assert.equal(edge.inferEdgeRegionFromCountry('SG'), 'sg');
  assert.equal(edge.inferEdgeRegionFromCountry('KR'), null);
  assert.equal(edge.inferEdgeRegionFromCountry(''), null);
});

test('parseDomainsInput normalizes, deduplicates, and flags invalid entries', () => {
  const res = edge.parseDomainsInput('App.Example.com., *.Example.com\napp.example.com, bad_host, localhost');
  assert.deepEqual(res.valid, ['app.example.com', '*.example.com']);
  assert.deepEqual(res.invalid, ['bad_host', 'localhost']);
});

test('detectEdgePortConflicts detects matching ports and installed landing services', () => {
  const same = edge.detectEdgePortConflicts(443, 443, []);
  assert.equal(same.length, 1);
  assert.match(same[0], /443/);

  const lp = [
    {
      protocol: 'anytls',
      installed: true,
      running: true,
      port: 443,
      transport: 'tcp',
      detail: '',
    },
    {
      protocol: 'ss',
      installed: false,
      running: false,
      port: 80,
      transport: 'tcp_udp',
      detail: '',
    },
  ];
  const conflicts = edge.detectEdgePortConflicts(80, 443, lp);
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0], /ANYTLS/);
});

test('defaultEdgeWafConfig keeps all WAF toggles off and helpers count/format cleanly', () => {
  const waf = edge.defaultEdgeWafConfig();
  assert.equal(waf.enabled, false);
  assert.equal(waf.rate_limit_enabled, false);
  assert.equal(waf.block_sensitive_paths, false);
  assert.equal(waf.block_sqli_xss_traversal, false);
  assert.equal(waf.block_bad_ua, false);
  assert.equal(waf.pow_enabled, false);
  assert.equal(edge.countActiveWafFeatures(waf), 0);

  waf.enabled = true;
  waf.block_sensitive_paths = true;
  waf.pow_enabled = true;
  waf.ip_blacklist = ['198.51.100.1'];
  assert.equal(edge.countActiveWafFeatures(waf), 3);
  assert.deepEqual(edge.parseLinesInput('1.1.1.1\n2.2.2.2, 1.1.1.1; '), ['1.1.1.1', '2.2.2.2']);
  assert.equal(edge.formatWafRuleLabel('attack_pattern'), 'SQLi/XSS/穿越');
  assert.equal(edge.formatWafActionBadge('block').tone, 'err');
  assert.equal(edge.formatWafActionBadge('observe').tone, 'warn');
});
