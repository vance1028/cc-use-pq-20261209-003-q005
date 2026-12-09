import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../bin/projection.js', import.meta.url));
const symbols = fileURLToPath(new URL('../fixtures/symbols.json', import.meta.url));
const schedule = fileURLToPath(new URL('../fixtures/schedule.json', import.meta.url));
const handoffSchedule = fileURLToPath(new URL('../fixtures/handoff-schedule.json', import.meta.url));
const handoffSpec = fileURLToPath(new URL('../fixtures/handoff.json', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'projection-accept-'));
const archive = join(directory, 'archive');
const input = profile => join(directory, profile + '.lux');
const common = profile => ['--capture', input(profile), '--symbols', symbols, '--schedule', schedule];
const relayPrefix = join(directory, 'relay');

async function command(...args) {
  const { stdout } = await exec(process.execPath, [entry, ...args],
    { maxBuffer: 4 * 1024 * 1024, timeout: 10_000, windowsHide: true });
  return JSON.parse(stdout);
}

const start = performance.now();
try {
  await mkdir(archive);
  for (const profile of ['incident', 'clear', 'incomplete']) {
    await command('capture', '--out', input(profile), '--profile', profile);
    assert.ok((await readFile(input(profile))).length > 100);
  }
  const healthy = await command('analyze', ...common('clear'));
  assert.equal(healthy.screenings.find(slot => slot.id === 'hill-matinee').disposition, 'clear');
  const damaged = await command('analyze', ...common('incomplete'));
  const city = damaged.screenings.find(slot => slot.id === 'city-matinee');
  assert.equal(city.disposition, 'insufficient');
  assert.equal(city.picture.state, 'undetermined');
  assert.ok(damaged.capture.issues.some(issue => issue.code === 'bad-crc'));
  const saved = await command('ingest', '--archive', archive, ...common('incident'));
  const repeated = await command('ingest', '--archive', archive, ...common('incident'));
  assert.equal(repeated.id, saved.id);
  const checked = await command('replay', '--archive', archive, '--id', saved.id);
  assert.deepEqual(checked.report.totals, { clear: 1, review: 1, insufficient: 0 });
  const detail = await command('investigate', '--archive', archive, '--id', saved.id,
    '--screening', 'city-matinee');
  assert.ok(detail.checks.some(item => item.kind === 'deadline-observed' && item.detail.delayMs === 5));
  const interruption = detail.checks.find(item => item.kind === 'signal-interruption');
  assert.equal(interruption.detail.durationMs, 22);
  assert.ok(detail.frames.some(frame => frame.record.kind === 'load'));
  assert.ok(detail.frames.every(frame => frame.status === 'verified-frame'));

  // Dual-recorder handover: corroboration, backup fill and an unresolvable
  // identity conflict must all survive intake, replay and frame verification.
  const relay = await command('capture-handoff', '--dir', directory, '--prefix', 'relay');
  assert.ok(relay.primary.endsWith('relay.primary.lux'));
  const handoffReport = await command('analyze-handoff',
    '--primary', relay.primary, '--backup', relay.backup,
    '--symbols', symbols, '--schedule', handoffSchedule, '--handoff', handoffSpec);
  assert.equal(handoffReport.disposition, 'review');
  assert.equal(handoffReport.assist.state, 'disputed');
  assert.equal(handoffReport.interruptions[0].basis, 'backup-fill');
  assert.deepEqual(handoffReport.totals.corroborated, 2);
  const handoffReceipt = await command('ingest-handoff', '--archive', archive,
    '--primary', relay.primary, '--backup', relay.backup,
    '--symbols', symbols, '--schedule', handoffSchedule, '--handoff', handoffSpec);
  const handoffReplay = await command('replay-handoff', '--archive', archive,
    '--id', handoffReceipt.id);
  assert.deepEqual(handoffReplay.report.totals, handoffReceipt.totals);
  const handoffDetail = await command('investigate-handoff', '--archive', archive,
    '--id', handoffReceipt.id);
  assert.ok(handoffDetail.frames.every(frame => frame.status === 'verified-frame'));
  assert.deepEqual([...new Set(handoffDetail.frames.map(frame => frame.role))].sort(),
    ['backup', 'primary']);
  assert.ok(handoffDetail.conflicts.some(item => item.kind === 'identity-conflict'));

  const elapsedMs = Math.round(performance.now() - start);
  assert.ok(elapsedMs < 25_000);
  console.log(JSON.stringify({
    profiles: ['incident', 'clear', 'incomplete'],
    totals: checked.report.totals,
    corroboratingFrames: detail.frames.length,
    handoff: handoffReceipt.totals,
    handoffFrames: handoffDetail.frames.length,
    elapsedMs
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
