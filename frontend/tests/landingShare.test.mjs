import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '../src');

async function loadTsModule(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(srcRoot, relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const code = result.outputFiles[0].text;
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

const landingShare = await loadTsModule('utils/landingShare.ts');

test('AnyTLS acme-cf direct share uses domain host, skip-cert-verify=false, insecure=0, and no leaf fingerprint', () => {
  const detail = {
    protocol: 'anytls',
    installed: true,
    running: true,
    port: 8443,
    transport: 'tcp',
    detail: 'example.com · ACME',
    password: 'my-secret-password',
    sni: 'example.com',
    cert_mode: 'acme-cf',
    cert_sha256: 'a'.repeat(64), // Even if present, must NOT be pinned for ACME certs
  };

  const cfg = landingShare.buildLandingClientConfigs(detail, {
    serverHost: '203.0.113.10',
    serverPort: 8443,
    tag: 'HK-AnyTLS',
    preferSniAsHost: true,
  });

  assert.match(cfg.uri, /^anytls:\/\/my-secret-password@example\.com:8443\/\?sni=example\.com&insecure=0#/);
  assert.ok(cfg.surge.includes('example.com, 8443'));
  assert.ok(cfg.surge.includes('skip-cert-verify=false'));
  assert.ok(!cfg.surge.includes('server-cert-fingerprint-sha256'));
  assert.ok(cfg.clash.includes('server: example.com'));
  assert.ok(cfg.clash.includes('skip-cert-verify: false'));
  assert.ok(!cfg.clash.includes('fingerprint:'));

  const sb = JSON.parse(cfg.singbox);
  assert.equal(sb.server, 'example.com');
  assert.equal(sb.tls.server_name, 'example.com');
  assert.equal(sb.tls.insecure, false);
});

test('AnyTLS acme-dns via relay rule keeps relay entry host while keeping CA verification and no fingerprint', () => {
  const detail = {
    protocol: 'anytls',
    installed: true,
    running: true,
    port: 8443,
    transport: 'tcp',
    detail: 'hk1.example.com · ACME',
    password: 'pass',
    sni: 'hk1.example.com',
    cert_mode: 'acme-dns',
    acme_dns: 'dns_ali',
    cert_sha256: 'b'.repeat(64),
  };

  const cfg = landingShare.buildLandingClientConfigs(detail, {
    serverHost: 'relay.example.net',
    serverPort: 53036,
    tag: 'SZ-HK-AnyTLS',
    preferSniAsHost: false,
  });

  assert.match(cfg.uri, /^anytls:\/\/pass@relay\.example\.net:53036\/\?sni=hk1\.example\.com&insecure=0#/);
  assert.ok(cfg.surge.includes('relay.example.net, 53036'));
  assert.ok(cfg.surge.includes('sni=hk1.example.com'));
  assert.ok(cfg.surge.includes('skip-cert-verify=false'));
  assert.ok(!cfg.surge.includes('server-cert-fingerprint-sha256'));
});

test('AnyTLS self-signed cert preserves SHA-256 fingerprint pinning and insecure=1', () => {
  const fp = 'c'.repeat(64);
  const detail = {
    protocol: 'anytls',
    installed: true,
    running: true,
    port: 8443,
    transport: 'tcp',
    detail: 'www.bing.com',
    password: 'pass',
    sni: 'www.bing.com',
    cert_mode: 'self-signed',
    cert_sha256: fp,
  };

  const cfg = landingShare.buildLandingClientConfigs(detail, {
    serverHost: '203.0.113.10',
    serverPort: 8443,
    tag: 'SelfSigned',
    preferSniAsHost: true,
  });

  assert.match(cfg.uri, /^anytls:\/\/pass@203\.0\.113\.10:8443\/\?sni=www\.bing\.com&insecure=1#/);
  assert.ok(cfg.surge.includes(`server-cert-fingerprint-sha256=${fp}`));
  assert.ok(cfg.clash.includes(`fingerprint: "${fp}"`));
  assert.ok(cfg.clash.includes('skip-cert-verify: true'));
});
