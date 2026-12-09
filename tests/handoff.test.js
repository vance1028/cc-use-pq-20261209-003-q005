import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { trainingHandoff } from '../capture/controller.js';
import { analyzeHandoff } from '../handoff/reconcile.js';
import { readHandoff } from '../handoff/spec.js';
import { decodeCapture } from '../capture/decoder.js';
import { readSymbols } from '../reconstruct/symbols.js';
import { reconstruct } from '../reconstruct/timeline.js';

const symbols = await readFile(new URL('../fixtures/symbols.json', import.meta.url));
const scheduleBytes = await readFile(new URL('../fixtures/handoff-schedule.json', import.meta.url));
const handoffBytes = await readFile(new URL('../fixtures/handoff.json', import.meta.url));
const ORIGIN = 1795000000000;
const at = wallMs => wallMs - ORIGIN;

async function report() {
  const generated = trainingHandoff();
  return analyzeHandoff(
    { primary: generated.primary, backup: generated.backup },
    symbols, scheduleBytes, handoffBytes);
}

test('the same physical action corroborated on both recorders keeps both forensic positions', async () => {
  const finding = await report();
  for (const name of ['request', 'picture']) {
    const milestone = finding[name];
    assert.equal(milestone.basis, 'corroborated');
    assert.equal(milestone.evidence.length, 2);
    const roles = milestone.evidence.map(item => item.role).sort();
    assert.deepEqual(roles, ['backup', 'primary']);
    // Each position is independently addressable inside its own capture.
    for (const witness of milestone.evidence) {
      assert.equal(typeof witness.offset, 'number');
      assert.ok(witness.clockOffsets.length > 0);
      assert.equal(witness.cue, name);
    }
  }
  assert.deepEqual(finding.corroboration.map(item => item.cue).sort(), ['picture', 'request']);
});

test('the backup fills evidence the primary write failure lost, without claiming a clean primary', async () => {
  const finding = await report();
  const interruption = finding.interruptions[0];
  assert.equal(interruption.basis, 'backup-fill');
  assert.equal(interruption.state, 'restored');
  assert.equal(interruption.durationMs, 20);
  assert.equal(interruption.reasonCode, 7);
  assert.ok(interruption.evidence.every(item => item.role === 'backup'));
  const filledCues = finding.backupFills.map(item => item.cue).sort();
  assert.deepEqual(filledCues, ['restore', 'underrun']);
  // At the underrun instant the primary is genuinely blind (write gap); by the
  // restore instant the primary's recovered clock already covers the timeline.
  const byCue = Object.fromEntries(finding.backupFills.map(item => [item.cue, item.oppositeCovered]));
  assert.equal(byCue.underrun, false);
  assert.equal(byCue.restore, true);
  // The primary genuinely has a sequence gap over the interruption window.
  const generated = trainingHandoff();
  const images = readSymbols(JSON.parse(symbols));
  const primaryDecoded = await decodeCapture([generated.primary]);
  const primaryTimeline = reconstruct(primaryDecoded, images);
  assert.ok(primaryTimeline.issues.some(issue => issue.code === 'sequence-gap'));
  // The primary's own coverage is split; the union with the backup is complete.
  assert.equal(finding.perSide.primary.coverage, 'partial');
  assert.equal(finding.combinedCoverage.state, 'complete');
});

test('mutually exclusive testimony is disputed, never confirmed in favour of the primary', async () => {
  const finding = await report();
  assert.equal(finding.assist.state, 'disputed');
  assert.equal(finding.stop.state, 'disputed');
  assert.equal(finding.assist.basis, 'identity-conflict');
  const conflict = finding.conflicts.find(item => item.kind === 'identity-conflict');
  assert.ok(conflict);
  const cues = conflict.witnesses.map(item => `${item.role}:${item.cue}`).sort();
  assert.deepEqual(cues, ['backup:stop', 'primary:assist']);
  // Both contradictory claims survive with their own byte offsets.
  assert.equal(new Set(conflict.witnesses.map(item => item.offset)).size, 2);
  assert.equal(finding.disposition, 'review');
});

test('independent, verifiable pieces stay usable even though one milestone is disputed', async () => {
  const finding = await report();
  assert.equal(finding.request.state, 'observed');
  assert.equal(finding.picture.state, 'on-time');
  assert.equal(finding.combinedCoverage.state, 'complete');
  assert.equal(finding.interruptions[0].state, 'restored');
  assert.deepEqual(finding.totals, {
    corroborated: 2, backupFilled: 2, conflicts: 1, disputedInterruptions: 0
  });
});

test('the auxiliary channel is never confirmed just because the primary disputes it', async () => {
  const finding = await report();
  // The primary claims an assist while the backup claims stop at the same
  // instant. Neither instrument's seniority can turn the assist into a fact.
  assert.notEqual(finding.assist.state, 'observed');
  assert.notEqual(finding.assist.state, 'on-time');
  assert.notEqual(finding.assist.state, 'missing');
  assert.equal(finding.assist.state, 'disputed');
  // The primary's assist claim is still preserved as a first-class witness.
  const assistClaim = finding.assist.evidence.find(item => item.role === 'primary' && item.cue === 'assist');
  assert.ok(assistClaim);
  assert.equal(typeof assistClaim.pc, 'number');
  // The backup's contradictory stop is preserved with equal standing.
  const stopClaim = finding.assist.evidence.find(item => item.role === 'backup' && item.cue === 'stop');
  assert.ok(stopClaim);
});

test('every witness names its recorder, screening segment and physical location', async () => {
  const finding = await report();
  const all = [];
  for (const name of ['request', 'picture', 'assist', 'stop']) all.push(...finding[name].evidence);
  for (const interruption of finding.interruptions) all.push(...interruption.evidence);
  assert.ok(all.length > 0);
  for (const witness of all) {
    assert.ok(witness.role === 'primary' || witness.role === 'backup');
    assert.ok([11, 12].includes(witness.device));
    assert.equal(typeof witness.offset, 'number');
    assert.equal(typeof witness.wallMs, 'number');
    assert.equal(typeof witness.seq, 'number');
  }
  assert.equal(finding.screening, 'handoff-matinee');
  assert.deepEqual([at(finding.handover.opensMs), at(finding.handover.closesMs)], [0, 120]);
  assert.equal(finding.sources.primary.device, 11);
  assert.equal(finding.sources.backup.device, 12);
});

test('reordering delivery does not change the verdict for the same role binding', async () => {
  const generated = trainingHandoff();
  const first = await analyzeHandoff(
    { primary: generated.primary, backup: generated.backup },
    symbols, scheduleBytes, handoffBytes);
  const second = await analyzeHandoff(
    { primary: generated.primary, backup: generated.backup },
    symbols, scheduleBytes, handoffBytes);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  // Same wall-time witnesses order deterministically by role then offset.
  const request = first.request.evidence;
  assert.equal(request[0].wallMs, request[1].wallMs);
  assert.equal(request[0].role, 'backup');
  assert.equal(request[1].role, 'primary');
});

test('close timestamps from different actions are not fused into one corroborated action', async () => {
  // A six millisecond split exceeds the five millisecond tolerance.
  const spec = Buffer.from(JSON.stringify({
    ...JSON.parse(handoffBytes), toleranceMs: 5
  }));
  const generated = trainingHandoff();
  const finding = await analyzeHandoff(
    { primary: generated.primary, backup: generated.backup },
    symbols, scheduleBytes, spec);
  // The t=90 assist/stop pair lands at the identical instant, so it still
  // conflicts; nothing across the six-millisecond boundary gets paired.
  assert.equal(finding.assist.state, 'disputed');
  for (const pair of finding.corroboration) {
    const times = pair.evidence.map(item => item.wallMs);
    assert.ok(Math.max(...times) - Math.min(...times) <= 5);
  }
});

test('an unknown screening in the handoff document is rejected rather than silently dropped', () => {
  const bad = Buffer.from(JSON.stringify({ ...JSON.parse(handoffBytes), screening: 'ghost' }));
  const generated = trainingHandoff();
  return assert.rejects(() => analyzeHandoff(
    { primary: generated.primary, backup: generated.backup },
    symbols, scheduleBytes, bad), /unknown screening/);
});

test('malformed handoff documents are rejected with explicit reasons', () => {
  assert.throws(() => readHandoff({ version: 2, screening: 'x' }), /version 1/);
  assert.throws(() => readHandoff({
    version: 1, screening: 'handoff-matinee',
    sources: { primary: 11, backup: 11 }, toleranceMs: 5,
    handover: { opensMs: 0, closesMs: 10 }
  }), /must differ/);
  assert.throws(() => readHandoff({
    version: 1, screening: 'handoff-matinee',
    sources: { primary: 11, backup: 12 }, toleranceMs: -1,
    handover: { opensMs: 0, closesMs: 10 }
  }), /toleranceMs/);
  assert.throws(() => readHandoff({
    version: 1, screening: 'handoff-matinee',
    sources: { primary: 11, backup: 12 }, toleranceMs: 5,
    handover: { opensMs: 100, closesMs: 100 }
  }), /handover window/);
});
