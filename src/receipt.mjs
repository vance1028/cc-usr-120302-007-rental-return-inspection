// 柜台回执：把检验结论与人工费用事件折叠成版本化押金回执。
// 系统不依据测距定价：争议预留金额只能由复核员的 hold-decision 登记，
// 没登记金额的争议区域只生成“待登记”行，绝不自动估价。
// 任何改变责任或费用的后续事件都会产生新版本，并标注受影响通知方。

import { createHash } from 'node:crypto';

const OUTCOME_LABEL = {
  'verified-clean': '已核对无损',
  'disputed-open': '争议待补证',
  uncovered: '缺区无有效观察',
  'pending-reinspection': '待复验使用部位',
  liable: '已认定责任',
  released: '复核放行',
};

/**
 * 按接收顺序重放事件，生成回执版本序列。
 * 每个版本都不可变；重放同样的输入必然得到同样的版本号与摘要。
 */
export function buildReceipts(envelopes, inspection, profiles) {
  const order = profiles.orders[inspection.rentalId];
  const events = [...envelopes].sort((a, b) => a.receivedAtMs - b.receivedAtMs);
  const holds = new Map(); // area -> hold
  const charges = [];
  const revisions = [];
  const receipts = [];
  let handoverSeen = false;

  const issue = ({ reason, atMs, envelope, notify = ['customer', 'counter'], changedAreas = [] }) => {
    receipts.push(issueReceipt({
      version: receipts.length + 1,
      reason,
      atMs,
      order, inspection, holds, charges,
      quarantine: inspection.quarantine,
      notify,
      changedAreas,
      deliveryId: envelope?.deliveryId ?? null,
    }));
  };

  for (const envelope of events) {
    const { kind, payload } = envelope.frame;
    if (kind === 'handover' && payload.vehicle === inspection.vehicle) {
      handoverSeen = true;
      issue({ reason: '车辆与钥匙实物交回', atMs: envelope.receivedAtMs, envelope });
      continue;
    }
    if (!handoverSeen) continue;
    if (kind === 'scan-area' && payload.vehicle === inspection.vehicle) {
      issue({
        reason: `扫描证据更新：${payload.area}`,
        atMs: envelope.receivedAtMs,
        envelope,
        changedAreas: [payload.area],
      });
    } else if (kind === 'hold-decision' && payload.rental === inspection.rentalId) {
      const totalHeld = [...holds.values()]
        .reduce((sum, hold) => sum + hold.amountMinor, 0);
      const amount = payload.amountMinor;
      if (totalHeld + amount > order.depositMinor) {
        revisions.push({
          deliveryId: envelope.deliveryId,
          rejected: true,
          reason: 'hold-exceeds-deposit',
          detail: `预留累计 ${totalHeld + amount} 超过押金 ${order.depositMinor}`,
        });
        continue;
      }
      const existing = holds.get(payload.area);
      holds.set(payload.area, {
        area: payload.area,
        amountMinor: amount,
        basis: payload.basis,
        sinceMs: envelope.frame.observedAtMs,
        deliveryId: envelope.deliveryId,
        supersedes: existing?.deliveryId ?? null,
      });
      issue({
        reason: `争议预留登记：${payload.area}`,
        atMs: envelope.receivedAtMs,
        envelope,
        changedAreas: [payload.area],
      });
    } else if (kind === 'counter-charge' && payload.rental === inspection.rentalId) {
      charges.push({
        amountMinor: payload.amountMinor,
        reason: payload.reason,
        sinceMs: envelope.frame.observedAtMs,
        deliveryId: envelope.deliveryId,
      });
      issue({ reason: `柜台确认费用：${payload.reason}`, atMs: envelope.receivedAtMs, envelope });
    } else if (kind === 'area-resolution' && payload.rental === inspection.rentalId) {
      const hold = holds.get(payload.area);
      if (payload.decision === 'released' && hold) holds.delete(payload.area);
      issue({
        reason: payload.decision === 'liable'
          ? `复核认定责任：${payload.area}`
          : `复核放行：${payload.area}`,
        atMs: envelope.receivedAtMs,
        envelope,
        notify: ['customer', 'counter', 'store'],
        changedAreas: [payload.area],
      });
    }
  }

  // 没有 handover 事件时（例如身份隔离场景），仍给出一份基于当前证据的草稿回执。
  if (!handoverSeen && receipts.length === 0) {
    issue({
      reason: '尚未交回，仅汇总当前证据',
      atMs: events.length ? events[events.length - 1].receivedAtMs : 0,
      notify: ['counter'],
    });
  }

  return {
    rentalId: inspection.rentalId,
    current: receipts[receipts.length - 1],
    versions: receipts,
    rejected: revisions,
  };
}

function issueReceipt({
  version, reason, atMs, order, inspection, holds, charges,
  notify = ['customer', 'counter'], changedAreas = [], quarantine = [], deliveryId = null,
}) {
  const confirmedMinor = charges.reduce((sum, charge) => sum + charge.amountMinor, 0);
  const heldMinor = [...holds.values()].reduce((sum, hold) => sum + hold.amountMinor, 0);
  const pendingAreas = inspection.areas
    .filter(area => area.outcome !== 'verified-clean' && area.outcome !== 'released' && !holds.has(area.area))
    .map(area => area.area);

  const lines = inspection.areas.map(area => ({
    area: area.area,
    kind: area.kind,
    outcome: area.outcome,
    outcomeLabel: OUTCOME_LABEL[area.outcome] ?? area.outcome,
    coveredRatio: area.inbound.coveredRatio,
    admissible: area.inbound.admissible,
    calibrationComparable: area.calibrationComparable,
    hold: holds.get(area.area) ?? null,
    resolution: area.resolution,
    photos: area.photos,
  }));

  const receipt = {
    rentalId: inspection.rentalId,
    vehicle: inspection.vehicle,
    version,
    issuedAtMs: atMs,
    reason,
    sourceDeliveryId: deliveryId,
    keysReturned: inspection.handover?.keys ?? false,
    deposit: {
      totalMinor: order.depositMinor,
      confirmedMinor,
      heldMinor,
      pendingRegistrationAreas: pendingAreas,
      releasableMinor: order.depositMinor - confirmedMinor - heldMinor,
    },
    evidenceDeadlineMs: order.evidenceUntilMs,
    lines,
    notices: buildNotices({
      order, confirmedMinor, heldMinor, pendingAreas, inspection,
    }),
    notifyParties: notify,
    changedAreas,
    quarantineSummary: quarantine.map(item => ({
      deliveryId: item.deliveryId, reason: item.reason, detail: item.detail,
    })),
  };
  return { ...receipt, digest: digestReceipt(receipt) };
}

function buildNotices({ order, confirmedMinor, heldMinor, pendingAreas, inspection }) {
  const deadlineSec = Math.round(order.evidenceUntilMs / 1000);
  const notices = [
    `押金总额 ${formatMoney(order.depositMinor)}：可确认费用 ${formatMoney(confirmedMinor)}，`
      + `争议预留 ${formatMoney(heldMinor)}，当前可释放 ${formatMoney(order.depositMinor - confirmedMinor - heldMinor)}。`,
    `补证期限为场景基准后 ${deadlineSec} 秒（${order.evidenceUntilMs} 毫秒），`
      + '逾期补扫只入档不改变本回执。',
  ];
  if (pendingAreas.length) {
    notices.push(`以下区域尚未闭环且未登记预留金额，押金暂不能全额结算：${pendingAreas.join('、')}。`);
  }
  if (inspection.lateEvidence.length) {
    notices.push(`有 ${inspection.lateEvidence.length} 条补扫晚于补证期限，已单独入档、未参与采信。`);
  }
  for (const item of inspection.quarantine) {
    notices.push(`投递 ${item.deliveryId} 因 ${item.reason} 被隔离：${item.detail}。`);
  }
  return notices;
}

/** 金额最小单位转元展示，避免浮点（120000 -> 1200.00 元）。 */
export function formatMoney(minor) {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return `${sign}${(abs / 100).toFixed(2)} 元`;
}

/** 规范化 JSON 后取 SHA-256，作为回执版本的证据摘要。 */
export function digestReceipt(receipt) {
  const canonical = stableStringify(withoutDigest(receipt));
  return createHash('sha256').update(canonical).digest('hex');
}

function withoutDigest(receipt) {
  const { digest, ...rest } = receipt;
  return rest;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}
