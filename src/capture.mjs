// 采集层：把 NDJSON 投递封装整理成可重放的事件流。
// 纯函数模块，不读文件、不读时钟，便于单元测试与确定性重跑。
//
// 两个时间维度（单位均为场景基准之后的毫秒）：
// - receivedAtMs：站点收到投递的时刻，决定“在某个处理时点能不能看见”；
// - observedAtMs：来源已知或估计的观察时刻，决定证据截止与补扫先后。

/** 帧身份：同一 source/boot/seq 即同一原始帧，重传只允许换投递编号。 */
export function frameKey(frame) {
  return `${frame.source}|${frame.boot}|${frame.seq}`;
}

/**
 * 解析投递流：
 * - 校验封装与载荷的最小形状；
 * - 重复帧身份只保留首次投递，后续投递进入重传记录；
 * - 不做任何车辆归属判断，归属由检验层结合订单处理。
 */
export function ingestEnvelopes(envelopes) {
  const events = [];
  const retries = [];
  const seen = new Map();
  for (const envelope of envelopes) {
    validateEnvelope(envelope);
    const key = frameKey(envelope.frame);
    if (seen.has(key)) {
      retries.push({
        deliveryId: envelope.deliveryId,
        firstDeliveryId: seen.get(key),
        frameKey: key,
        receivedAtMs: envelope.receivedAtMs,
      });
      continue;
    }
    seen.set(key, envelope.deliveryId);
    events.push(envelope);
  }
  return { events, retries };
}

/** 校验单条投递封装，形状不合法直接报错（脏输入不静默吞掉）。 */
export function validateEnvelope(envelope) {
  const { deliveryId, receivedAtMs, frame } = envelope ?? {};
  if (typeof deliveryId !== 'string' || deliveryId.length === 0) {
    throw new Error('deliveryId 必须是非空字符串');
  }
  if (!Number.isSafeInteger(receivedAtMs) || receivedAtMs < 0) {
    throw new Error('receivedAtMs 必须是非负安全整数');
  }
  if (!frame || typeof frame !== 'object') {
    throw new Error('frame 缺失');
  }
  for (const field of ['source', 'boot', 'kind']) {
    if (typeof frame[field] !== 'string' || frame[field].length === 0) {
      throw new Error(`frame.${field} 必须是非空字符串`);
    }
  }
  if (!Number.isSafeInteger(frame.seq) || frame.seq < 0) {
    throw new Error('frame.seq 必须是非负安全整数');
  }
  if (!Number.isSafeInteger(frame.observedAtMs) || frame.observedAtMs < 0) {
    throw new Error('frame.observedAtMs 必须是非负安全整数');
  }
  if (!frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) {
    throw new Error('frame.payload 必须是对象');
  }
  validatePayload(frame.kind, frame.payload);
}

const payloadRules = {
  'scan-area': p => ['scan', 'vehicle', 'area', 'calibration'].every(f => typeof p[f] === 'string' && p[f].length)
    && (p.coverage === null || typeof p.coverage === 'number')
    && (p.depthMm === null || typeof p.depthMm === 'number')
    && (p.occluder === undefined || typeof p.occluder === 'string')
    && (p.photo === undefined || typeof p.photo === 'string'),
  'customer-statement': p => typeof p.rental === 'string' && typeof p.area === 'string'
    && (p.photo === undefined || typeof p.photo === 'string')
    && typeof p.disputed === 'boolean',
  handover: p => typeof p.vehicle === 'string' && typeof p.scan === 'string' && typeof p.keys === 'boolean',
  'counter-charge': p => typeof p.rental === 'string' && typeof p.reason === 'string'
    && Number.isSafeInteger(p.amountMinor) && p.amountMinor >= 0,
  'area-resolution': p => typeof p.rental === 'string' && typeof p.area === 'string'
    && ['liable', 'released'].includes(p.decision),
  'hold-decision': p => typeof p.rental === 'string' && typeof p.area === 'string'
    && Number.isSafeInteger(p.amountMinor) && p.amountMinor >= 0
    && typeof p.basis === 'string' && p.basis.length > 0,
  wash: p => typeof p.vehicle === 'string',
  'next-handover': p => typeof p.vehicle === 'string' && typeof p.toRental === 'string'
    && (p.restrictions === undefined || (Array.isArray(p.restrictions)
      && p.restrictions.every(item => typeof item === 'string'))),
  'dispatch-action': p => typeof p.vehicle === 'string'
    && ['hold-supplement', 'swap', 'release'].includes(p.action)
    && (p.swapVehicle === undefined || typeof p.swapVehicle === 'string'),
};

function validatePayload(kind, payload) {
  const rule = payloadRules[kind];
  if (!rule) {
    throw new Error(`未知消息类型 ${kind}`);
  }
  if (!rule(payload)) {
    throw new Error(`${kind} 载荷字段无效`);
  }
}

/** 支持的消息类型清单（供工具与文档核对）。 */
export const MESSAGE_KINDS = Object.keys(payloadRules);
