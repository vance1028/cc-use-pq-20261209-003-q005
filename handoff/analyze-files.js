import { createReadStream } from 'node:fs';
import { readDocument } from '../screening/analyze.js';
import { analyzeHandoff } from './reconcile.js';

export async function analyzeHandoffFiles(paths) {
  const [symbols, schedule, handoff] = await Promise.all([
    readDocument(paths.symbols, 'symbols'),
    readDocument(paths.schedule, 'schedule'),
    readDocument(paths.handoff, 'handoff')
  ]);
  const captures = {
    primary: createReadStream(paths.primary),
    backup: createReadStream(paths.backup)
  };
  return analyzeHandoff(captures, symbols, schedule, handoff);
}
