import { CAPTURE_LIMIT, ObjectStore } from './objects.js';
import { replayHandoff } from './handoff.js';
import { selectFrames } from '../capture/describe.js';

function corresponding(reference, frame) {
  return frame.status === 'verified-frame' &&
    frame.record.device === reference.device &&
    frame.record.seq === reference.seq &&
    frame.record.pc === reference.pc;
}

// Collect every witness position referenced by the reconciled report, tagged by
// which recorder (and therefore which archived capture) it lives in.
function collectReferences(report) {
  const byRole = { primary: new Map(), backup: new Map() };
  const add = witness => {
    if (!witness || witness.offset === undefined || !byRole[witness.role]) return;
    byRole[witness.role].set(witness.offset, witness);
  };
  for (const milestone of ['request', 'picture', 'assist', 'stop']) {
    for (const witness of report[milestone].evidence) add(witness);
  }
  for (const interruption of report.interruptions) {
    for (const witness of interruption.evidence) add(witness);
  }
  for (const conflict of report.conflicts) {
    for (const witness of conflict.witnesses ?? []) add(witness);
    if (conflict.witness) add(conflict.witness);
  }
  for (const fill of report.backupFills) add(fill.witness);
  for (const item of report.corroboration) {
    for (const witness of item.evidence) add(witness);
  }
  return byRole;
}

export async function investigateHandoff(root, id) {
  const { report, receipt } = await replayHandoff(root, id);
  const references = collectReferences(report);
  const store = new ObjectStore(root);
  const roleCapture = {
    primary: receipt.objects.primaryCapture,
    backup: receipt.objects.backupCapture
  };
  const frames = [];
  for (const roleName of ['primary', 'backup']) {
    const wanted = [...references[roleName].keys()].sort((a, b) => a - b);
    if (!wanted.length) continue;
    const stream = store.streamObject(roleCapture[roleName], CAPTURE_LIMIT);
    const selected = await selectFrames(stream, wanted);
    for (const [index, frame] of selected.entries()) {
      const reference = references[roleName].get(wanted[index]);
      if (!corresponding(reference, frame)) {
        throw new Error(`handoff frame does not support finding at offset ${wanted[index]}`);
      }
      frames.push({ role: roleName, ...frame,
        source: roleCapture[roleName].sha256, cue: reference.cue });
    }
  }
  frames.sort((a, b) => a.role.localeCompare(b.role, 'en') || a.offset - b.offset);
  return {
    id,
    screening: report.screening,
    venue: report.venue,
    window: report.window,
    handover: report.handover,
    disposition: report.disposition,
    totals: report.totals,
    conflicts: report.conflicts,
    backupFills: report.backupFills,
    corroboration: report.corroboration,
    frames
  };
}
