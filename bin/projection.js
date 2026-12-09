import { parseArgs } from 'node:util';
import { analyzeFiles } from '../screening/analyze.js';
import { ingestCase, inspectCase, replayCase } from '../archive/case.js';
import { writeTrainingCapture, writeTrainingHandoff } from '../capture/controller.js';
import { investigateCase } from '../archive/investigate.js';
import { compareCases } from '../archive/compare.js';
import { readSelectedFrames } from '../capture/describe.js';
import { ingestHandoff, inspectHandoff, replayHandoff } from '../archive/handoff.js';
import { investigateHandoff } from '../archive/handoff-investigate.js';
import { analyzeHandoffFiles } from '../handoff/analyze-files.js';

const usage = `projection <operation> [options]
  capture --out <file> [--profile incident|clear|incomplete]
  capture-handoff --dir <directory> --prefix <name>
  analyze --capture <file> --symbols <file> --schedule <file>
  analyze-handoff --primary <file> --backup <file> --symbols <file> --schedule <file> --handoff <file>
  ingest  --archive <directory> --capture <file> --symbols <file> --schedule <file>
  inspect --archive <directory> --id <receipt>
  replay  --archive <directory> --id <receipt>
  investigate --archive <directory> --id <receipt> --screening <screening>
  compare --archive <directory> --before <receipt> --after <receipt>
  ingest-handoff --archive <directory> --primary <file> --backup <file> --symbols <file> --schedule <file> --handoff <file>
  inspect-handoff --archive <directory> --id <receipt>
  replay-handoff --archive <directory> --id <receipt>
  investigate-handoff --archive <directory> --id <receipt>
  frames --capture <file> --offsets <comma-separated byte offsets>`;

const commands = {
  capture: { required: ['out'], optional: ['profile'] },
  'capture-handoff': { required: ['dir', 'prefix'], optional: [] },
  analyze: { required: ['capture', 'symbols', 'schedule'], optional: [] },
  'analyze-handoff': { required: ['primary', 'backup', 'symbols', 'schedule', 'handoff'], optional: [] },
  ingest: { required: ['archive', 'capture', 'symbols', 'schedule'], optional: [] },
  inspect: { required: ['archive', 'id'], optional: [] },
  replay: { required: ['archive', 'id'], optional: [] },
  investigate: { required: ['archive', 'id', 'screening'], optional: [] },
  compare: { required: ['archive', 'before', 'after'], optional: [] },
  'ingest-handoff': { required: ['archive', 'primary', 'backup', 'symbols', 'schedule', 'handoff'], optional: [] },
  'inspect-handoff': { required: ['archive', 'id'], optional: [] },
  'replay-handoff': { required: ['archive', 'id'], optional: [] },
  'investigate-handoff': { required: ['archive', 'id'], optional: [] },
  frames: { required: ['capture', 'offsets'], optional: [] }
};

function options(command, args) {
  const spec = Object.hasOwn(commands, command) ? commands[command] : null;
  if (!spec) throw new Error('unknown operation; use --help');
  const valid = Object.fromEntries([...spec.required, ...spec.optional].map(key =>
    [key, { type: 'string' }]));
  const { values, tokens } = parseArgs({ args, options: valid, tokens: true, strict: true });
  const names = new Set();
  for (const token of tokens) {
    if (names.has(token.name)) throw new Error(`duplicate option --${token.name}`);
    names.add(token.name);
  }
  for (const key of spec.required) {
    if (!values[key]) throw new Error(`missing --${key}`);
  }
  return values;
}

async function execute(command, values) {
  switch (command) {
    case 'capture':
      await writeTrainingCapture(values.out, values.profile);
      return { path: values.out, profile: values.profile ?? 'incident' };
    case 'capture-handoff':
      return writeTrainingHandoff(values.dir, values.prefix);
    case 'analyze':
      return analyzeFiles(values);
    case 'analyze-handoff':
      return analyzeHandoffFiles(values);
    case 'ingest-handoff':
      return ingestHandoff(values.archive, {
        primaryCapture: values.primary, backupCapture: values.backup,
        symbols: values.symbols, schedule: values.schedule, handoff: values.handoff
      });
    case 'inspect-handoff':
      return inspectHandoff(values.archive, values.id);
    case 'replay-handoff':
      return replayHandoff(values.archive, values.id);
    case 'investigate-handoff':
      return investigateHandoff(values.archive, values.id);
    case 'ingest':
      return ingestCase(values.archive, values);
    case 'inspect':
      return inspectCase(values.archive, values.id);
    case 'replay':
      return replayCase(values.archive, values.id);
    case 'investigate':
      return investigateCase(values.archive, values.id, values.screening);
    case 'compare':
      return compareCases(values.archive, values.before, values.after);
    case 'frames': {
      const fields = values.offsets.split(',');
      if (fields.some(field => !/^(0|[1-9][0-9]*)$/.test(field))) {
        throw new TypeError('offsets must be decimal byte positions');
      }
      return readSelectedFrames(values.capture, fields.map(Number));
    }
  }
}

async function run(args) {
  const [command, ...rest] = args;
  if (!command || (command === '--help' && !rest.length)) {
    process.stdout.write(usage + '\n');
    return;
  }
  const result = await execute(command, options(command, rest));
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`projection: ${error.message}\n`);
  process.exitCode = 1;
}
