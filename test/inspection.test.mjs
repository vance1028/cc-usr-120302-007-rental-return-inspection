import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readCapture } from '../tools/read-capture.mjs';
import { ingestEnvelopes } from '../src/capture.mjs';
import { buildInspection } from '../src/inspection.mjs';
import { calibrationsComparable, isAdmissible, mergeObservations } from '../src/coverage.mjs';

const profiles = JSON.parse(readFileSync(
  new URL('../fixtures/profiles.json', import.meta.url), 'utf8'));
const scan = (overrides = {}) => ({
  source: 'dock-a', scan: 'scan-in-31', vehicle: 'car-31', area: 'rear-panel',
  calibration: 'c8', coverage: 0.9, depthMm: 1, ...overrides,
});

test('校准相同可比较；不同校准必须显式登记等价对', () => {
  const empty = { equivalentCalibrationPairs: [] };
  assert.equal(calibrationsComparable('c8', 'c8', empty), true);
  assert.equal(calibrationsComparable('c7', 'c8', empty), false);
  const registered = { equivalentCalibrationPairs: [['c7', 'c8']] };
  assert.equal(calibrationsComparable('c8', 'c7', registered), true);
});

test('低于设备质量门槛或区域不在设备清单内的观察不可采信，校准差异由检验层另判', () => {
  assert.equal(isAdmissible(scan({ coverage: 0.5 }), profiles.scannerProfiles), false);
  assert.equal(isAdmissible(scan({ coverage: 0.95 }), profiles.scannerProfiles), true);
  assert.equal(isAdmissible(scan({ area: 'roof', coverage: 1 }), profiles.scannerProfiles), false);
  // 旧校准下的高质量观察仍可作为基线保留，可比较性不归本函数管
  assert.equal(isAdmissible(scan({ calibration: 'c7', coverage: 1 }), profiles.scannerProfiles), true);
});

test('同区多观察取最大覆盖而非相加，缺区不会被冒充无损', () => {
  const merged = mergeObservations(
    [scan({ coverage: 0.32 }), scan({ source: 'wand', calibration: 'w2', coverage: 0.4 })],
    profiles.scannerProfiles);
  assert.equal(merged.coveredRatio, 0.4);
  assert.equal(merged.uncoveredRatio, 0.6);
  assert.equal(merged.admissible, false);
  assert.equal(merged.sources.length, 2);
});

test('外车、旧会话、外单陈述全部隔离，不进入本车区域结论', () => {
  const envelopes = readCapture(new URL('../fixtures/scenarios/foreign-frames.ndjson', import.meta.url));
  const { events } = ingestEnvelopes(envelopes);
  const inspection = buildInspection(events, profiles);
  const reasons = inspection.quarantine.map(item => item.reason).sort();
  assert.deepEqual(reasons, ['foreign-rental', 'foreign-session', 'foreign-vehicle', 'foreign-vehicle']);
  const rearPanel = inspection.areas.find(area => area.area === 'rear-panel');
  assert.equal(rearPanel.outcome, 'uncovered');
  assert.equal(inspection.lateEvidence.length, 1);
  assert.equal(inspection.lateEvidence[0].reason, 'after-evidence-deadline');
});

test('校准断裂时双侧观察只能待复验，不能直接作差', () => {
  const envelopes = readCapture(new URL('../fixtures/scenarios/baseline-return.ndjson', import.meta.url));
  const { events } = ingestEnvelopes(envelopes);
  const inspection = buildInspection(events, profiles);
  const wheel = inspection.areas.find(area => area.area === 'rear-wheel');
  // 入库整体因手持补扫达标而可采信，但出库 c7 与入库 c8/w2 未登记等价关系
  assert.equal(wheel.inbound.admissible, true);
  assert.equal(wheel.outbound.admissible, true);
  assert.equal(wheel.calibrationComparable, false);
  assert.equal(wheel.outcome, 'pending-reinspection');
  // 来源级标记区分达标与不达标观察，扫描架低覆盖观察仍可溯源
  const dock = wheel.inbound.sources.find(source => source.source === 'dock-a');
  const wand = wheel.inbound.sources.find(source => source.source === 'wand');
  assert.equal(dock.admissible, false);
  assert.equal(wand.admissible, true);
});

test('客户争议与人工复核优先于自动状态，系统不产生定损结论', () => {
  const envelopes = readCapture(new URL('../fixtures/scenarios/clear-handover.ndjson', import.meta.url));
  const { events } = ingestEnvelopes(envelopes);
  const inspection = buildInspection(events, profiles);
  const panel = inspection.areas.find(area => area.area === 'rear-panel');
  assert.equal(panel.resolution.decision, 'released');
  assert.equal(panel.outcome, 'released');
  const outcomes = new Set(inspection.areas.map(area => area.outcome));
  for (const forbidden of ['damage', 'liable-auto', 'scratched']) {
    assert.equal(outcomes.has(forbidden), false);
  }
});
