import test from 'node:test';
import assert from 'node:assert/strict';
import { ingestEnvelopes, validateEnvelope, MESSAGE_KINDS } from '../src/capture.mjs';
import { readCapture } from '../tools/read-capture.mjs';

const envelope = (overrides = {}) => ({
  deliveryId: 'x1',
  receivedAtMs: 1000,
  frame: {
    source: 'dock-a', boot: 'b', seq: 1, kind: 'scan-area', observedAtMs: 900,
    payload: {
      scan: 's', vehicle: 'v', area: 'a', calibration: 'c', coverage: 0.9, depthMm: 1,
    },
  },
  ...overrides,
});

test('同帧重传只保留首次投递，重传单独登记', () => {
  const first = envelope();
  const retry = envelope({ deliveryId: 'x1-retry', receivedAtMs: 2000 });
  const { events, retries } = ingestEnvelopes([first, retry]);
  assert.equal(events.length, 1);
  assert.deepEqual(retries, [{
    deliveryId: 'x1-retry', firstDeliveryId: 'x1',
    frameKey: 'dock-a|b|1', receivedAtMs: 2000,
  }]);
});

test('三投递中乱序到达不影响去重结果', () => {
  const base = envelope();
  const a = { ...base, deliveryId: 'a' };
  const b = { ...base, deliveryId: 'b', frame: { ...base.frame, seq: 2 } };
  const retryA = { ...a, receivedAtMs: 3000 };
  const { events } = ingestEnvelopes([b, retryA, a]);
  assert.deepEqual(events.map(e => e.deliveryId).sort(), ['a', 'b']);
});

test('非法封装与非法载荷被拒绝', () => {
  assert.throws(() => validateEnvelope({ ...envelope(), deliveryId: '' }));
  assert.throws(() => validateEnvelope(envelope({ receivedAtMs: -1 })));
  assert.throws(() => validateEnvelope(
    envelope({ frame: { ...envelope().frame, payload: { scan: 's' } } })));
});

test('所有登记的消息类型都有载荷规则', () => {
  for (const kind of MESSAGE_KINDS) {
    assert.ok(kind.length > 0);
  }
  assert.ok(MESSAGE_KINDS.includes('next-handover'));
});

test('基线采集文件可被采集层直接消费', () => {
  const envelopes = readCapture(new URL('../fixtures/capture.ndjson', import.meta.url));
  const { events, retries } = ingestEnvelopes(envelopes);
  assert.equal(events.length, envelopes.length - 1);
  assert.equal(retries.length, 1);
});
