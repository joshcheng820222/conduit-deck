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

const tcp = await loadTsModule('utils/tcpTuning.ts');

test('recommended buffer profile and default tuning match node roles', () => {
  for (const role of ['entry', 'exit', 'relay']) {
    assert.equal(tcp.recommendedBufferProfileForRole(role), 'balanced');
    assert.deepEqual(tcp.defaultTcpTuningForRole(role), {
      qdisc: 'fq',
      congestion_control: 'bbr',
      buffer_profile: 'balanced',
    });
  }
  for (const role of ['overseas_direct', 'egress', 'landing']) {
    assert.equal(tcp.recommendedBufferProfileForRole(role), 'high_bdp');
    assert.deepEqual(tcp.defaultTcpTuningForRole(role), {
      qdisc: 'fq',
      congestion_control: 'bbr',
      buffer_profile: 'high_bdp',
    });
  }
});

test('nodeSupportsTcpTuning enforces semver >= 1.7.0', () => {
  assert.equal(tcp.nodeSupportsTcpTuning(null), false);
  assert.equal(tcp.nodeSupportsTcpTuning('1.6.0'), false);
  assert.equal(tcp.nodeSupportsTcpTuning('v1.6.9'), false);
  assert.equal(tcp.nodeSupportsTcpTuning('1.7.0'), true);
  assert.equal(tcp.nodeSupportsTcpTuning('v1.7.1-rc1'), true);
  assert.equal(tcp.nodeSupportsTcpTuning('2.0.0'), true);
});

test('formatTcpStateBadge and isOptimalFqBbr classify live kernel states accurately', () => {
  assert.equal(tcp.formatTcpStateBadge(null), null);

  const fqBbr = {
    qdisc: 'fq',
    congestion_control: 'bbr',
    available_cc: ['reno', 'cubic', 'bbr'],
    kernel_version: '6.8.0-generic',
    rmem_max: 16777216,
    wmem_max: 16777216,
    bbr_v3: false,
  };
  assert.equal(tcp.isOptimalFqBbr(fqBbr), true);
  assert.deepEqual(tcp.formatTcpStateBadge(fqBbr), { label: 'fq+bbr', tone: 'ok' });

  const bbr3 = { ...fqBbr, bbr_v3: true };
  assert.deepEqual(tcp.formatTcpStateBadge(bbr3), { label: 'fq+bbr3', tone: 'ok' });

  const cubic = { ...fqBbr, qdisc: 'fq_codel', congestion_control: 'cubic' };
  assert.equal(tcp.isOptimalFqBbr(cubic), false);
  assert.deepEqual(tcp.formatTcpStateBadge(cubic), {
    label: 'fq_codel+cubic',
    tone: 'warn',
  });

  const fqCodelBbr = { ...fqBbr, qdisc: 'fq_codel', congestion_control: 'bbr' };
  assert.equal(tcp.isOptimalFqBbr(fqCodelBbr), false);
  assert.deepEqual(tcp.formatTcpStateBadge(fqCodelBbr), {
    label: 'fq_codel+bbr',
    tone: 'neutral',
  });
});

test('buildCcSelectOptions prioritizes kernel available algorithms without duplicates', () => {
  const opts = tcp.buildCcSelectOptions(['reno', 'cubic', 'bbr', 'bbrplus'], 'bbr');
  const values = opts.map((o) => o.value);
  assert.equal(new Set(values).size, values.length);
  assert.equal(opts[0].kernelReady, true);
  assert.ok(values.includes('bbrplus'));
  assert.ok(values.includes('keep'));
  assert.equal(tcp.formatTcpBufferBytes(16777216), '16MB');
  assert.equal(tcp.formatTcpBufferBytes(33554432), '32MB');
});
