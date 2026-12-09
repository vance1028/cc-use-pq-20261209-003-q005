import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { ObjectStore, CAPTURE_LIMIT, REPORT_LIMIT, requireDigest } from './objects.js';
import { JSON_LIMIT, parseDocument, readDocument } from '../screening/analyze.js';
import { analyzeHandoff } from '../handoff/reconcile.js';
import { readHandoff } from '../handoff/spec.js';

const RECEIPT_LIMIT = 16 * 1024;
const ROLES = ['primaryCapture', 'backupCapture', 'symbols', 'schedule', 'handoff', 'report'];
const LIMITS = {
  primaryCapture: CAPTURE_LIMIT,
  backupCapture: CAPTURE_LIMIT,
  symbols: JSON_LIMIT,
  schedule: JSON_LIMIT,
  handoff: JSON_LIMIT,
  report: REPORT_LIMIT
};
const CAPTURE_ROLES = ['primaryCapture', 'backupCapture'];

function bytes(value) {
  return Buffer.from(JSON.stringify(value) + '\n', 'utf8');
}

function readHandoffReceipt(buffer) {
  const receipt = parseDocument(buffer, 'handoff receipt');
  if (!receipt || receipt.version !== 1 || receipt.analysis !== 'projection-handoff/v1' ||
      !receipt.objects || Object.keys(receipt.objects).length !== ROLES.length) {
    throw new TypeError('invalid handoff receipt');
  }
  for (const role of ROLES) {
    const item = receipt.objects[role];
    if (!item || Object.keys(item).length !== 2 ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.bytes > LIMITS[role]) {
      throw new TypeError(`invalid receipt object for ${role}`);
    }
    requireDigest(item.sha256);
  }
  return receipt;
}

async function analyzeStored(store, objects) {
  const [symbols, schedule, handoff] = await Promise.all(
    ['symbols', 'schedule', 'handoff'].map(role =>
      store.read('objects', objects[role].sha256, LIMITS[role], objects[role])));
  const spec = readHandoff(parseDocument(handoff, 'handoff'));
  const captures = {
    primary: store.streamObject(objects.primaryCapture, CAPTURE_LIMIT),
    backup: store.streamObject(objects.backupCapture, CAPTURE_LIMIT)
  };
  const sources = {
    primary: objects.primaryCapture.sha256,
    backup: objects.backupCapture.sha256
  };
  return analyzeHandoff(captures, symbols, schedule, handoff, sources);
}

export async function ingestHandoff(root, paths) {
  const store = new ObjectStore(root);
  const objects = {};
  const roles = ['primaryCapture', 'backupCapture', 'symbols', 'schedule', 'handoff'];
  for (const role of roles) {
    objects[role] = await store.put('objects', createReadStream(paths[role]), LIMITS[role]);
  }
  const report = await analyzeStored(store, objects);
  objects.report = await store.put('objects', [bytes(report)], REPORT_LIMIT);
  const receipt = { version: 1, analysis: 'projection-handoff/v1', objects };
  const saved = await store.put('receipts', [bytes(receipt)], RECEIPT_LIMIT);
  return { id: saved.sha256, receipt, totals: report.totals, disposition: report.disposition };
}

export async function inspectHandoff(root, id) {
  const store = new ObjectStore(root);
  const receipt = readHandoffReceipt(await store.read('receipts', id, RECEIPT_LIMIT));
  const stored = receipt.objects.report;
  const report = await store.read('objects', stored.sha256, REPORT_LIMIT, stored);
  return { id, receipt, report: JSON.parse(report.toString('utf8')) };
}

export async function replayHandoff(root, id) {
  const store = new ObjectStore(root);
  const receipt = readHandoffReceipt(await store.read('receipts', id, RECEIPT_LIMIT));
  const stored = receipt.objects.report;
  const [saved, report] = await Promise.all([
    store.read('objects', stored.sha256, REPORT_LIMIT, stored),
    analyzeStored(store, receipt.objects)
  ]);
  if (!bytes(report).equals(saved)) {
    throw new Error(`archived handoff report differs from replay: ${id}`);
  }
  return { id, receipt, report };
}

export { CAPTURE_ROLES };
