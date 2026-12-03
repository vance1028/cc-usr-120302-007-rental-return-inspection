// 场景运行器：读取一个 NDJSON 场景与合成档案，输出完整还车轨迹。
// 用法：node tools/run-scenario.mjs [场景文件] [--summary]
import { readFileSync } from 'node:fs';
import { readCapture } from './read-capture.mjs';
import { runSimulation } from '../src/simulation.mjs';

const scenarioArg = process.argv[2] && !process.argv[2].startsWith('--')
  ? process.argv[2]
  : new URL('../fixtures/scenarios/baseline-return.ndjson', import.meta.url);
const summaryOnly = process.argv.includes('--summary');

const envelopes = readCapture(scenarioArg);
const profiles = JSON.parse(readFileSync(
  new URL('../fixtures/profiles.json', import.meta.url), 'utf8'));
const trace = runSimulation(envelopes, profiles);

if (summaryOnly) {
  process.stdout.write(JSON.stringify(trace.summary, null, 2) + '\n');
} else {
  process.stdout.write(JSON.stringify(trace, null, 2) + '\n');
}
