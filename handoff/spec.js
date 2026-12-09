import { isWord } from '../capture/frame.js';

function id(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value);
}

export function readHandoff(document) {
  if (!document || document.version !== 1 || typeof document.screening !== 'string' ||
      !id(document.screening)) {
    throw new TypeError('handoff must contain version 1 and a screening id');
  }
  const roles = ['primary', 'backup'];
  if (!document.sources || typeof document.sources !== 'object' ||
      roles.some(name => !isWord(document.sources[name]) || document.sources[name] === 0)) {
    throw new TypeError('handoff must name nonzero primary and backup recorder devices');
  }
  const { primary, backup } = document.sources;
  if (primary === backup) throw new TypeError('handoff recorder devices must differ');
  const toleranceMs = document.toleranceMs ?? 5;
  if (!Number.isSafeInteger(toleranceMs) || toleranceMs < 0 || toleranceMs > 60_000) {
    throw new TypeError('handoff toleranceMs must be between 0 and 60000 ms');
  }
  const handover = document.handover;
  if (!handover || !Number.isSafeInteger(handover.opensMs) ||
      !Number.isSafeInteger(handover.closesMs) || handover.opensMs >= handover.closesMs) {
    throw new TypeError('handoff handover window must be a valid half-open interval');
  }
  return {
    version: 1,
    screening: document.screening,
    sources: { primary, backup },
    toleranceMs,
    handover: { opensMs: handover.opensMs, closesMs: handover.closesMs }
  };
}
