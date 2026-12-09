import { Buffer } from 'node:buffer';
import { readSchedule } from '../screening/schedule.js';
import { assessDevice } from '../screening/assessment.js';
import { reconstruct } from '../reconstruct/timeline.js';
import { decodeCapture } from '../capture/decoder.js';
import { readSymbols } from '../reconstruct/symbols.js';
import { readHandoff } from './spec.js';

const MILESTONES = ['request', 'picture', 'assist', 'stop'];
const ROLE_ORDER = { backup: 0, primary: 1 };

function witness(event, roleName, source) {
  return {
    role: roleName,
    source,
    wallMs: event.wallMs,
    cue: event.symbol.cue,
    value: event.value,
    device: event.device,
    seq: event.seq,
    offset: event.offset,
    pc: event.pc,
    epoch: event.epoch,
    run: event.run,
    bootOffset: event.bootOffset,
    loadOffset: event.symbol.loadOffset,
    clockOffsets: event.clockOffsets
  };
}

function inHandover(event, handover) {
  return event.wallMs >= handover.opensMs && event.wallMs < handover.closesMs;
}

function resolvedCues(events) {
  return events
    .filter(event => event.symbol.status === 'resolved' && event.wallMs !== null)
    .sort((a, b) => a.wallMs - b.wallMs || a.offset - b.offset);
}

// Reconcile resolved cue witnesses from the two independent recorders. Output is
// symmetric: swapping the primary and backup inputs never changes the result.
function reconcileCues(sides, spec) {
  const lists = sides.map(side =>
    resolvedCues(side.events).map(event => ({ event, roleName: side.roleName, source: side.source })));
  const remaining = lists.map(rows => new Set(rows));
  const pairs = [];
  const conflicts = [];
  const fills = [];
  const [leftRows, rightRows] = lists;

  // 1. Same-cue witnesses within the tolerance are the same physical action seen
  //    twice. Both forensic positions are retained.
  for (const row of leftRows) {
    let best = null;
    for (const candidate of rightRows) {
      if (!remaining[1].has(candidate)) continue;
      if (candidate.event.symbol.cue !== row.event.symbol.cue) continue;
      const distance = Math.abs(candidate.event.wallMs - row.event.wallMs);
      if (distance > spec.toleranceMs) continue;
      if (!best || distance < best.distance) best = { candidate, distance };
    }
    if (best) {
      remaining[0].delete(row);
      remaining[1].delete(best.candidate);
      pairs.push({ cue: row.event.symbol.cue, witnesses: [row, best.candidate] });
    }
  }

  // 2. Different-cue witnesses inside the handover window that are close in time
  //    are mutually exclusive testimony about the same moment: an identity
  //    conflict neither side can settle by seniority. Same-cue leftovers cannot
  //    conflict (they would have paired in phase 1).
  for (const row of [...remaining[0]]) {
    let best = null;
    for (const candidate of rightRows) {
      if (!remaining[1].has(candidate)) continue;
      if (candidate.event.symbol.cue === row.event.symbol.cue) continue;
      if (!inHandover(row.event, spec.handover) || !inHandover(candidate.event, spec.handover)) continue;
      const distance = Math.abs(candidate.event.wallMs - row.event.wallMs);
      if (distance > spec.toleranceMs) continue;
      if (!best || distance < best.distance) best = { candidate, distance };
    }
    if (best) {
      remaining[0].delete(row);
      remaining[1].delete(best.candidate);
      conflicts.push({
        kind: 'identity-conflict',
        window: { ...spec.handover },
        witnesses: [
          witness(row.event, row.roleName, row.source),
          witness(best.candidate.event, best.candidate.roleName, best.candidate.source)
        ]
      });
    }
  }

  // 3. An unpaired witness is a fill only if the other side has continuous
  //    coverage at that instant; otherwise the other side is simply silent.
  for (const [index, rows] of lists.entries()) {
    const otherIndex = index === 0 ? 1 : 0;
    for (const row of rows) {
      if (!remaining[index].has(row)) continue;
      remaining[index].delete(row);
      const coveredByOther = sides[otherIndex].coveredAt(row.event.wallMs);
      fills.push({
        kind: 'fill',
        cue: row.event.symbol.cue,
        role: row.roleName,
        oppositeCovered: coveredByOther,
        witness: witness(row.event, row.roleName, row.source)
      });
    }
  }
  return { pairs, conflicts, fills };
}

function pairWitnesses(pair) {
  return pair.witnesses
    .map(row => witness(row.event, row.roleName, row.source))
    .sort((a, b) => a.wallMs - b.wallMs || ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.offset - b.offset);
}

function earliest(pair) {
  return Math.min(...pair.witnesses.map(row => row.event.wallMs));
}

function mergedMilestone(name, slot, reconciliation, combinedComplete) {
  const pair = reconciliation.pairs.find(item => item.cue === name);
  if (pair) {
    const at = earliest(pair);
    const deadline = name === 'picture' ? slot.pictureDueMs :
      name === 'assist' ? slot.assistDueMs : null;
    const base = deadline === null ? { state: 'observed' } : {
      state: at <= deadline ? 'on-time' : 'late',
      delayMs: Math.max(0, at - deadline)
    };
    return { ...base, basis: 'corroborated', evidence: pairWitnesses(pair) };
  }
  const identityConflict = reconciliation.conflicts.find(conflict =>
    conflict.witnesses.some(item => item.cue === name));
  if (identityConflict) {
    return { state: 'disputed', basis: 'identity-conflict', evidence: identityConflict.witnesses };
  }
  const fills = reconciliation.fills.filter(item => item.cue === name);
  if (fills.length) {
    const fill = fills[0];
    const deadline = name === 'picture' ? slot.pictureDueMs :
      name === 'assist' ? slot.assistDueMs : null;
    const base = deadline === null ? { state: 'observed' } : {
      state: fill.witness.wallMs <= deadline ? 'on-time' : 'late',
      delayMs: Math.max(0, fill.witness.wallMs - deadline)
    };
    return { ...base, basis: fill.role === 'backup' ? 'backup-fill' : 'primary-fill',
      evidence: [fill.witness] };
  }
  if (combinedComplete) return { state: 'missing', basis: 'absent-on-both', evidence: [] };
  return { state: 'undetermined', basis: 'no-evidence', evidence: [] };
}

function interruptionRows(side) {
  return side.assessment.interruptions.map(entry => ({
    side, entry, startMs: entry.evidence[0].wallMs,
    endMs: entry.evidence.at(-1).wallMs
  }));
}

function interruptEvidence(rows) {
  return rows.flatMap(({ side, entry }) =>
    entry.evidence.map(row => witness(side.eventByOffset.get(row.offset), side.roleName, side.source)));
}

// Merge signal interruptions. Matching boundaries on both sides corroborate; an
// interruption visible on one side only is a fill while the other side covers it;
// open-ended or conflicting endings stay disputed rather than confirmed.
function reconcileInterruptions(sides) {
  const rows = sides.flatMap(interruptionRows);
  const used = new Set();
  const merged = [];
  for (let i = 0; i < rows.length; i++) {
    if (used.has(i)) continue;
    let match = -1;
    for (let j = i + 1; j < rows.length; j++) {
      if (used.has(j)) continue;
      const a = rows[i].entry;
      const b = rows[j].entry;
      if (a.state === b.state && a.durationMs === b.durationMs &&
          a.reasonCode === b.reasonCode) {
        match = j;
        break;
      }
    }
    if (match >= 0) {
      used.add(i);
      used.add(match);
      const entry = rows[i].entry;
      merged.push({
        state: entry.state, durationMs: entry.durationMs, reasonCode: entry.reasonCode,
        basis: 'corroborated', evidence: interruptEvidence([rows[i], rows[match]])
      });
    }
  }
  for (let i = 0; i < rows.length; i++) {
    if (used.has(i)) continue;
    used.add(i);
    const { side, entry } = rows[i];
    // An open-ended interruption on the only witness cannot be settled: the
    // missing endpoint is a genuine unknown, not evidence the other side could
    // supply. A determinate interruption (a measured, ended interval) is a fill
    // even where the other recorder's coverage is gapped, because that gap is
    // precisely the failure this recorder is compensating for.
    if (entry.durationMs === null) {
      merged.push({
        state: 'disputed', durationMs: null, reasonCode: entry.reasonCode,
        basis: 'unverifiable-ending', evidence: interruptEvidence([rows[i]])
      });
      continue;
    }
    merged.push({
      state: entry.state, durationMs: entry.durationMs, reasonCode: entry.reasonCode,
      basis: side.roleName === 'backup' ? 'backup-fill' : 'primary-fill',
      evidence: interruptEvidence([rows[i]])
    });
  }
  merged.sort((a, b) => (a.evidence[0]?.wallMs ?? 0) - (b.evidence[0]?.wallMs ?? 0));
  return merged;
}

function findSlot(schedule, screeningId) {
  for (const slots of schedule.values()) {
    const found = slots.find(slot => slot.id === screeningId);
    if (found) return found;
  }
  return null;
}

// Both recorder devices witness the same controller screening. Route each
// recorder's events into the shared slot by time, ignoring the slot's own
// device number, which names the controller rather than the recorders.
function routeToSlot(events, slot) {
  return events.filter(event => event.wallMs !== null &&
    event.wallMs >= slot.opensMs && event.wallMs < slot.closesMs);
}

function sideCoverage(timeline, device) {
  return timeline.coverage.filter(span => span.device === device);
}

export async function analyzeHandoff(captures, symbolsBytes, scheduleBytes, handoffBytes,
  sources = {}) {
  const images = readSymbols(parseJson(symbolsBytes, 'symbols'));
  const schedule = readSchedule(parseJson(scheduleBytes, 'schedule'));
  const spec = readHandoff(parseJson(handoffBytes, 'handoff'));
  const slot = findSlot(schedule, spec.screening);
  if (!slot) throw new Error(`unknown screening in handoff: ${spec.screening}`);

  const ordered = [
    { roleName: 'primary', device: spec.sources.primary, capture: captures.primary,
      digest: sources.primary ?? null },
    { roleName: 'backup', device: spec.sources.backup, capture: captures.backup,
      digest: sources.backup ?? null }
  ];
  const sides = [];
  for (const side of ordered) {
    const decoded = await decodeCapture(asChunks(side.capture));
    const timeline = reconstruct(decoded, images);
    const events = routeToSlot(timeline.events, slot);
    const coverage = sideCoverage(timeline, side.device);
    const assessment = assessDevice(slot, events, coverage);
    const spans = coverage.filter(span =>
      span.startMs < slot.closesMs && span.endMs > slot.opensMs)
      .map(span => ({
        role: side.roleName, source: side.digest, epoch: span.epoch, run: span.run,
        bootOffset: span.bootOffset,
        startMs: Math.max(span.startMs, slot.opensMs),
        endMs: Math.min(span.endMs, slot.closesMs),
        startOffset: span.startOffset, endOffset: span.endOffset
      }));
    const coveredAt = timeMs => coverage.some(span =>
      span.startMs <= timeMs && span.endMs >= timeMs);
    const eventByOffset = new Map(events.map(event => [event.offset, event]));
    sides.push({ ...side, decoded, timeline, events, coverage, assessment, spans, coveredAt,
      eventByOffset });
  }

  const reconciliation = reconcileCues(sides, spec);
  const combinedSpans = [...sides.flatMap(side => side.coverage)].sort(
    (a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const combinedComplete = coversWindow(combinedSpans, slot.opensMs, slot.closesMs);
  const milestones = Object.fromEntries(MILESTONES.map(name =>
    [name, mergedMilestone(name, slot, reconciliation, combinedComplete)]));
  const assist = slot.assistRequired ? milestones.assist :
    { state: 'not-required', basis: 'not-required', evidence: milestones.assist.evidence };
  const interruptions = reconcileInterruptions(sides);

  const contested = reconciliation.conflicts.map(conflict => ({ ...conflict }));
  // Cues each side has already spoken to through a pair or an identity conflict.
  const spoken = [[], []];
  for (const pair of reconciliation.pairs) {
    for (const row of pair.witnesses) spoken[row.roleName === 'backup' ? 1 : 0].push(pair.cue);
  }
  for (const conflict of reconciliation.conflicts) {
    for (const item of conflict.witnesses) spoken[item.role === 'backup' ? 1 : 0].push(item.cue);
  }
  // A milestone seen on only one side while the other side continuously covers
  // that instant is an exclusive claim: the other recorder's silence is a
  // genuine contradiction, not merely missing data. Once the other side has
  // already testified to that milestone (for example an earlier stop), a later
  // repeat is the expected silence after the action, not a new contradiction.
  // Interruption cues (underrun/restore) are reconciled via the interruptions.
  const exclusiveClaims = reconciliation.fills
    .filter(fill => fill.oppositeCovered && MILESTONES.includes(fill.cue) &&
      !spoken[fill.role === 'backup' ? 0 : 1].includes(fill.cue))
    .map(fill => ({
      kind: 'exclusive-claim',
      cue: fill.cue,
      role: fill.role,
      witness: fill.witness
    }));
  const backupFills = reconciliation.fills.filter(fill => fill.role === 'backup')
    .map(fill => ({ cue: fill.cue, witness: fill.witness, oppositeCovered: fill.oppositeCovered }));
  const corroboration = reconciliation.pairs.map(pair => ({
    cue: pair.cue, evidence: pairWitnesses(pair)
  }));

  const disputedMilestones = MILESTONES.filter(name => milestones[name].state === 'disputed');
  const disposition = contested.length || exclusiveClaims.length || disputedMilestones.length ||
    interruptions.some(item => item.state === 'disputed') ? 'review' :
    Object.values(milestones).some(item => item.state === 'undetermined') ||
    !combinedComplete ? 'insufficient' : 'clear';

  return {
    version: 1,
    analysis: 'projection-handoff/v1',
    screening: slot.id,
    venue: slot.venue,
    window: { opensMs: slot.opensMs, closesMs: slot.closesMs },
    handover: { ...spec.handover, toleranceMs: spec.toleranceMs },
    sources: {
      primary: { device: spec.sources.primary, sha256: ordered[0].digest,
        captureBytes: sides[0].decoded.byteLength, issueCount: sides[0].decoded.issueCount },
      backup: { device: spec.sources.backup, sha256: ordered[1].digest,
        captureBytes: sides[1].decoded.byteLength, issueCount: sides[1].decoded.issueCount }
    },
    perSide: Object.fromEntries(sides.map(side => [side.roleName, {
      disposition: side.assessment.disposition,
      coverage: side.assessment.coverage,
      coverageSpans: side.spans,
      notices: side.assessment.notices
    }])),
    combinedCoverage: { state: combinedComplete ? 'complete' : 'partial', spans: combinedSpans.length },
    request: milestones.request,
    picture: milestones.picture,
    assist,
    stop: milestones.stop,
    interruptions,
    corroboration,
    backupFills,
    conflicts: [...contested, ...exclusiveClaims],
    disposition,
    totals: countOutcomes({ corroboration, backupFills, conflicts: [...contested, ...exclusiveClaims],
      interruptions })
  };
}

function countOutcomes(report) {
  return {
    corroborated: report.corroboration.length,
    backupFilled: report.backupFills.length,
    conflicts: report.conflicts.length,
    disputedInterruptions: report.interruptions.filter(item => item.state === 'disputed').length
  };
}

function coversWindow(spans, opensMs, closesMs) {
  const ordered = [...spans].sort((a, b) => a.startMs - b.startMs);
  let cursor = opensMs;
  for (const span of ordered) {
    if (span.startMs > cursor) return false;
    cursor = Math.max(cursor, span.endMs);
    if (cursor >= closesMs) return true;
  }
  return false;
}

async function* asChunks(capture) {
  if (Buffer.isBuffer(capture)) {
    yield capture;
    return;
  }
  for await (const chunk of capture) yield chunk;
}

function parseJson(bytes, name) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid ${name} JSON: ${error.message}`, { cause: error });
  }
}
