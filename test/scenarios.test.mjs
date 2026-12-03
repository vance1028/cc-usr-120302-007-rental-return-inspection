import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readCapture } from '../tools/read-capture.mjs';
import { runSimulation } from '../src/simulation.mjs';

const profiles = JSON.parse(readFileSync(
  new URL('../fixtures/profiles.json', import.meta.url), 'utf8'));
const run = file => runSimulation(
  readCapture(new URL(`../fixtures/scenarios/${file}`, import.meta.url)), profiles);

test('基线还车：交车即出回执，补扫与费用只产生修订版，押金三分', () => {
  const trace = run('baseline-return.ndjson');
  const { summary } = trace;
  assert.equal(summary.handoverCompleted, true);
  assert.equal(summary.handoverReceiptVersion, 1);
  assert.ok(summary.revisionsIssued >= 2);
  assert.equal(summary.deposit.confirmedMinor, 5000);
  assert.equal(summary.deposit.heldMinor, 20000);
  assert.equal(summary.deposit.releasableMinor, 95000);
  // 交车时刻的回执看不到之后才登记的费用
  const handover = trace.milestones.find(m => m.type === 'handover');
  assert.equal(handover.receipt.deposit.confirmedMinor, 0);
  assert.equal(handover.receipt.deposit.heldMinor, 0);
  // 清洗把外观争议区封存为不可恢复缺区
  assert.deepEqual(summary.washSealed[0].unrecoverableAreas, ['rear-panel']);
});

test('身份隔离：外车、旧会话、外单陈述都不能冒充本车证据，逾期补扫单独入档', () => {
  const trace = run('foreign-frames.ndjson');
  assert.equal(trace.summary.quarantined, 4);
  assert.equal(trace.summary.lateEvidence, 1);
  assert.equal(trace.inspection.areas[0].outcome, 'uncovered');
  assert.ok(trace.customerNotice.latestLines.some(line => line.includes('隔离')));
  assert.ok(trace.customerNotice.latestLines.some(line => line.includes('晚于补证期限')));
});

test('换车：合法换车交付通过，原车违规交付被拦截', () => {
  const trace = run('swap-vehicle.ndjson');
  assert.equal(trace.summary.currentDecision, 'swap');
  assert.equal(trace.handoverChecks.length, 2);
  assert.deepEqual(trace.handoverChecks.map(check => check.lawful), [true, false]);
  assert.ok(trace.dispatchActions[0].consistent);
});

test('清晰交车：全部闭环后无限制交付，押金全额可释放', () => {
  const trace = run('clear-handover.ndjson');
  assert.equal(trace.summary.currentDecision, 'release');
  assert.equal(trace.summary.handoverLawful, true);
  assert.equal(trace.summary.deposit.releasableMinor, 120000);
  assert.deepEqual(trace.summary.washSealed[0].unrecoverableAreas, []);
});

test('重跑确定性：同一轨迹两次运行的摘要与摘要值一致', () => {
  const a = run('baseline-return.ndjson');
  const b = run('baseline-return.ndjson');
  assert.equal(JSON.stringify(a.summary), JSON.stringify(b.summary));
  assert.equal(a.receipts.current.digest, b.receipts.current.digest);
});
