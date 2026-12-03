import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readCapture } from '../tools/read-capture.mjs';
import { ingestEnvelopes } from '../src/capture.mjs';
import { buildInspection } from '../src/inspection.mjs';
import { buildReceipts, formatMoney, digestReceipt } from '../src/receipt.mjs';

const profiles = JSON.parse(readFileSync(
  new URL('../fixtures/profiles.json', import.meta.url), 'utf8'));

const trace = file => {
  const envelopes = readCapture(new URL(`../fixtures/scenarios/${file}`, import.meta.url));
  const { events } = ingestEnvelopes(envelopes);
  const inspection = buildInspection(events, profiles);
  return { events, inspection, ledger: buildReceipts(events, inspection, profiles) };
};

test('交车回执拆分确认费用、争议预留与可释放金额', () => {
  const { ledger } = trace('baseline-return.ndjson');
  const current = ledger.current;
  assert.equal(current.deposit.confirmedMinor, 5000);
  assert.equal(current.deposit.heldMinor, 20000);
  assert.equal(current.deposit.releasableMinor, 95000);
  assert.deepEqual(current.deposit.pendingRegistrationAreas, ['rear-wheel']);
});

test('回执版本不可变且逐版递增，每次修订都带通知方与变更区域', () => {
  const { ledger } = trace('baseline-return.ndjson');
  assert.deepEqual(ledger.versions.map(r => r.version), [1, 2, 3, 4]);
  const digests = new Set(ledger.versions.map(r => r.digest));
  assert.equal(digests.size, ledger.versions.length);
  const revision = ledger.versions.find(r => r.reason.startsWith('争议预留登记'));
  assert.ok(revision.notifyParties.includes('customer'));
  assert.deepEqual(revision.changedAreas, ['rear-panel']);
  // 重放确定性：同样输入摘要完全一致
  const again = trace('baseline-return.ndjson').ledger;
  assert.equal(again.current.digest, ledger.current.digest);
});

test('预留累计超过押金的登记被拒绝并入 rejected，不产生新版本', () => {
  const envelopes = readCapture(new URL('../fixtures/scenarios/foreign-frames.ndjson', import.meta.url));
  const oversized = {
    deliveryId: 'z1', receivedAtMs: 90000,
    frame: {
      source: 'reviewer', boot: 'desk', seq: 9, kind: 'hold-decision', observedAtMs: 89999,
      payload: { rental: 'rental-out', area: 'rear-panel', amountMinor: 999999, basis: 'x' },
    },
  };
  const { events } = ingestEnvelopes([...envelopes, oversized]);
  const inspection = buildInspection(events, profiles);
  const ledger = buildReceipts(events, inspection, profiles);
  assert.equal(ledger.rejected[0].reason, 'hold-exceeds-deposit');
  assert.equal(ledger.current.deposit.heldMinor, 0);
});

test('复核放行释放对应预留，金额回到可释放项', () => {
  const { ledger } = trace('clear-handover.ndjson');
  assert.equal(ledger.current.deposit.heldMinor, 0);
  assert.equal(ledger.current.deposit.releasableMinor, 120000);
});

test('金额按最小单位格式化，避免浮点误差', () => {
  assert.equal(formatMoney(120000), '1200.00 元');
  assert.equal(formatMoney(5), '0.05 元');
});

test('回执摘要对键顺序不敏感', () => {
  const receipt = { a: 1, b: { x: 1, y: 2 } };
  const reordered = { b: { y: 2, x: 1 }, a: 1 };
  assert.equal(digestReceipt(receipt), digestReceipt(reordered));
});
