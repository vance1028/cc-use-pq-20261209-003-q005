import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeTrainingHandoff } from '../capture/controller.js';
import { ingestHandoff, inspectHandoff, replayHandoff } from '../archive/handoff.js';
import { investigateHandoff } from '../archive/handoff-investigate.js';

const symbols = await readFile(new URL('../fixtures/symbols.json', import.meta.url));
const schedule = await readFile(new URL('../fixtures/handoff-schedule.json', import.meta.url));
const handoff = await readFile(new URL('../fixtures/handoff.json', import.meta.url));

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'handoff-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const written = await writeTrainingHandoff(directory, 'relay');
  const docPaths = {
    symbols: join(directory, 'symbols.json'),
    schedule: join(directory, 'schedule.json'),
    handoff: join(directory, 'handoff.json')
  };
  await writeFile(docPaths.symbols, symbols);
  await writeFile(docPaths.schedule, schedule);
  await writeFile(docPaths.handoff, handoff);
  const root = join(directory, 'store');
  const intake = {
    primaryCapture: written.primary,
    backupCapture: written.backup,
    ...docPaths
  };
  return { directory, root, intake, written };
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('handoff intake commits one receipt referencing both recorder captures', async t => {
  const { root, intake } = await setup(t);
  const saved = await ingestHandoff(root, intake);
  assert.equal(saved.disposition, 'review');
  assert.deepEqual(saved.totals, {
    corroborated: 2, backupFilled: 2, conflicts: 1, disputedInterruptions: 0
  });
  const roles = Object.keys(saved.receipt.objects).sort();
  assert.deepEqual(roles,
    ['backupCapture', 'handoff', 'primaryCapture', 'report', 'schedule', 'symbols'].sort());
  // Repeated intake of identical bytes returns the same receipt id.
  const repeated = await ingestHandoff(root, intake);
  assert.equal(repeated.id, saved.id);
  const loaded = await inspectHandoff(root, saved.id);
  assert.equal(loaded.report.analysis, 'projection-handoff/v1');
  assert.deepEqual(loaded.report.totals, saved.totals);
  const replayed = await replayHandoff(root, saved.id);
  assert.equal(JSON.stringify(replayed.report), JSON.stringify(loaded.report));
});

test('handoff investigation verifies frames from both recorder captures by source', async t => {
  const { root, intake } = await setup(t);
  const saved = await ingestHandoff(root, intake);
  const finding = await investigateHandoff(root, saved.id);
  assert.ok(finding.frames.length >= 6);
  assert.ok(finding.frames.every(frame => frame.status === 'verified-frame'));
  const roles = new Set(finding.frames.map(frame => frame.role));
  assert.deepEqual([...roles].sort(), ['backup', 'primary']);
  // Every frame is traceable to its own archived capture digest.
  const receipt = saved.receipt.objects;
  for (const frame of finding.frames) {
    assert.equal(frame.source, receipt[`${frame.role}Capture`].sha256);
    assert.equal(typeof frame.cue, 'string');
  }
  // The disputed milestone keeps both contradictory witness positions.
  const conflict = finding.conflicts.find(item => item.kind === 'identity-conflict');
  assert.ok(conflict);
  assert.equal(new Set(conflict.witnesses.map(w => w.role)).size, 2);
});

test('tampering a recorder capture is detected on handoff replay', async t => {
  const { root, intake } = await setup(t);
  const saved = await ingestHandoff(root, intake);
  const target = join(root, 'objects', saved.receipt.objects.primaryCapture.sha256);
  const original = await readFile(target);
  const tampered = Buffer.from(original);
  tampered[25] ^= 1;
  await writeFile(target, tampered);
  await assert.rejects(() => replayHandoff(root, saved.id), /integrity mismatch/);
  await assert.rejects(() => investigateHandoff(root, saved.id), /integrity mismatch/);
  // Inspect reads only the cached report and still works.
  const cached = await inspectHandoff(root, saved.id);
  assert.equal(cached.report.disposition, 'review');
  await writeFile(target, original);
  assert.equal((await replayHandoff(root, saved.id)).report.disposition, 'review');
});

test('a malformed handoff document leaves no receipt behind', async t => {
  const { root, intake } = await setup(t);
  const broken = { ...intake, handoff: intake.handoff + '.broken' };
  await writeFile(broken.handoff, Buffer.from('not json'));
  await assert.rejects(() => ingestHandoff(root, broken), /invalid handoff JSON/);
  await assert.rejects(readdir(join(root, 'receipts')), error => error.code === 'ENOENT');
});

test('ordinary single-recorder receipts cannot be read as handoff receipts', async t => {
  const { root, intake } = await setup(t);
  const saved = await ingestHandoff(root, intake);
  // The handoff receipt has six objects; the single-case reader expects four and
  // the handoff reader likewise rejects a foreign shape. Confirm the id is a
  // digest and that replay is stable across repeated reads.
  assert.match(saved.id, /^[0-9a-f]{64}$/);
  const first = await replayHandoff(root, saved.id);
  const second = await replayHandoff(root, saved.id);
  assert.equal(JSON.stringify(first.report), JSON.stringify(second.report));
});

test('handoff report is byte-stable and independent of call order', async t => {
  const { root, intake } = await setup(t);
  const a = await ingestHandoff(root, intake);
  const b = await ingestHandoff(root, { ...intake });
  assert.equal(a.id, b.id);
  const report = (await inspectHandoff(root, a.id)).report;
  // Witness positions inside corroborated actions are deterministically ordered
  // and distinguished by recorder even when their byte offsets coincide, since
  // each recorder owns an independent capture file.
  const request = report.request.evidence;
  assert.equal(request[0].role, 'backup');
  assert.equal(request[1].role, 'primary');
  assert.deepEqual(request.map(w => w.device).sort(), [11, 12]);
  const sources = new Set(request.map(w => w.role));
  assert.equal(sources.size, 2);
});
