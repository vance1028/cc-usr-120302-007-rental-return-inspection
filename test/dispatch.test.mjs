import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readCapture } from '../tools/read-capture.mjs';
import { ingestEnvelopes } from '../src/capture.mjs';
import { buildInspection } from '../src/inspection.mjs';
import { planDispatch, sealEvidenceBeforeWash, verifyNextHandover } from '../src/dispatch.mjs';

const profiles = JSON.parse(readFileSync(
  new URL('../fixtures/profiles.json', import.meta.url), 'utf8'));

const inspect = file => {
  const envelopes = readCapture(new URL(`../fixtures/scenarios/${file}`, import.meta.url));
  return buildInspection(ingestEnvelopes(envelopes).events, profiles);
};

test('交车时点尚来得及：使用部位未闭环先保留车辆补扫', () => {
  const inspection = inspect('baseline-return.ndjson');
  const plan = planDispatch(inspection, profiles, 83000);
  assert.equal(plan.decision, 'hold-supplement');
  const wheel = plan.retain.checks.find(check => check.area === 'rear-wheel');
  assert.equal(wheel.feasible, true);
  assert.deepEqual(wheel.capableDevices.sort(), ['dock-a', 'wand']);
});

test('补扫前置时间赶不上提车窗口时改判换车，备选按整备完成时刻核对', () => {
  const inspection = inspect('swap-vehicle.ndjson');
  const plan = planDispatch(inspection, profiles, 120000);
  assert.equal(plan.decision, 'swap');
  const car52 = plan.swap.options.find(option => option.vehicle === 'car-52');
  assert.equal(car52.readyAtMs, 151000);
  assert.equal(car52.feasible, true);
  assert.equal(car52.readyBeforePickupEnd, true);
});

test('外观争议与使用部位未闭环在调度中分开列示', () => {
  const inspection = inspect('swap-vehicle.ndjson');
  const plan = planDispatch(inspection, profiles, 120000);
  assert.deepEqual(plan.operationalOpen, ['rear-wheel']);
  assert.deepEqual(plan.bodyOpen, ['left-door']);
});

test('清洗封存：washRetains 之外的未闭环区域列为不可恢复缺区', () => {
  const inspection = inspect('swap-vehicle.ndjson');
  const snapshot = sealEvidenceBeforeWash(inspection, profiles, 121500);
  assert.deepEqual(snapshot.unrecoverableAreas, ['left-door']);
  assert.deepEqual(snapshot.retainedAreas, ['rear-wheel']);
  assert.ok(snapshot.digest.length === 64);
});

test('原车违规交付被拦截并给出全部违规项，合法换车交付通过', () => {
  const inspection = inspect('swap-vehicle.ndjson');
  const plan = planDispatch(inspection, profiles, 120000);
  const snapshot = sealEvidenceBeforeWash(inspection, profiles, 121500);
  const planWithSnapshot = planDispatch(inspection, profiles, 120000, snapshot);
  const unlawful = verifyNextHandover(planWithSnapshot, {
    deliveryId: 's08',
    frame: { payload: { vehicle: 'car-31', toRental: 'rental-next', restrictions: [] } },
  });
  assert.equal(unlawful.lawful, false);
  assert.ok(unlawful.violations.some(text => text.includes('使用部位未复验')));
  assert.ok(unlawful.violations.some(text => text.includes('无法恢复')));
  assert.ok(unlawful.violations.some(text => text.includes('left-door')));

  const lawful = verifyNextHandover(plan, {
    deliveryId: 's07',
    frame: {
      payload: {
        vehicle: 'car-52', toRental: 'rental-next',
        restrictions: ['换车承接：原车 rear-wheel 待复验', 'left-door 争议随原车保留'],
      },
    },
  });
  assert.equal(lawful.lawful, true);
});

test('全部闭环时无条件限制、决策为 release', () => {
  const inspection = inspect('clear-handover.ndjson');
  const plan = planDispatch(inspection, profiles, 97000);
  assert.equal(plan.decision, 'release');
  assert.equal(plan.restrictions.length, 0);
  assert.equal(plan.requiredAcknowledgements.length, 0);
});
