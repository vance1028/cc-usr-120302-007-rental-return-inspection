// 检验层：把去重后的事件流绑定到具体租赁单，逐区域给出还车结论。
// 本模块不产生任何自动定损结论，也不依据测距定价；
// “可采信”只表示证据链完整，责任一律由人工复核事件登记。

import { calibrationsComparable, mergeObservations } from './coverage.mjs';
import { frameKey } from './capture.mjs';

/**
 * 构建一次还车检验。
 * @param {Array} envelopes 已去重的投递封装（顺序不限，内部按 receivedAtMs 排序）
 * @param {object} profiles fixtures/profiles.json 的内容
 * @param {string} rentalId 当前受理的租赁单
 */
export function buildInspection(envelopes, profiles, rentalId = 'rental-out') {
  const order = profiles.orders[rentalId];
  if (!order) throw new Error(`档案中不存在租赁单 ${rentalId}`);
  const events = [...envelopes].sort((a, b) => a.receivedAtMs - b.receivedAtMs);

  const handoverEnvelope = events.find(e => e.frame.kind === 'handover');
  const handover = handoverEnvelope && handoverEnvelope.frame.payload.vehicle === order.vehicle ? {
    atMs: handoverEnvelope.frame.observedAtMs,
    receivedAtMs: handoverEnvelope.receivedAtMs,
    keys: handoverEnvelope.frame.payload.keys,
    scan: handoverEnvelope.frame.payload.scan,
    deliveryId: handoverEnvelope.deliveryId,
  } : null;
  const inboundScan = handover?.scan ?? null;

  const quarantine = [];
  const lateEvidence = [];
  const inboundRows = new Map();
  const outboundRows = new Map();
  const statementsByArea = new Map();
  const resolutionsByArea = new Map();

  const pushObservation = (map, envelope) => {
    const payload = envelope.frame.payload;
    if (!map.has(payload.area)) map.set(payload.area, []);
    map.get(payload.area).push(toObservation(envelope));
  };

  for (const envelope of events) {
    const { kind, payload } = envelope.frame;
    if (kind === 'scan-area') {
      if (payload.vehicle !== order.vehicle) {
        quarantine.push(quarantineEntry(envelope, 'foreign-vehicle',
          `车辆 ${payload.vehicle} 不属于本单 ${order.vehicle}`));
        continue;
      }
      if (payload.scan !== order.departure && payload.scan !== inboundScan) {
        quarantine.push(quarantineEntry(envelope, 'foreign-session',
          `扫描会话 ${payload.scan} 既不是出库 ${order.departure} 也不是入库 ${inboundScan}`));
        continue;
      }
      // 超过补证截止的补扫：原件保留、标注逾期，不参与覆盖合成。
      if (envelope.frame.observedAtMs > order.evidenceUntilMs) {
        lateEvidence.push({ ...toObservation(envelope), reason: 'after-evidence-deadline' });
        continue;
      }
      if (payload.scan === order.departure) pushObservation(outboundRows, envelope);
      else pushObservation(inboundRows, envelope);
    } else if (kind === 'customer-statement') {
      if (payload.rental !== rentalId) {
        quarantine.push(quarantineEntry(envelope, 'foreign-rental',
          `陈述属于租赁单 ${payload.rental}`));
        continue;
      }
      if (!statementsByArea.has(payload.area)) statementsByArea.set(payload.area, []);
      statementsByArea.get(payload.area).push({
        disputed: payload.disputed,
        photo: payload.photo ?? null,
        observedAtMs: envelope.frame.observedAtMs,
        deliveryId: envelope.deliveryId,
      });
    } else if (kind === 'handover') {
      if (payload.vehicle !== order.vehicle) {
        quarantine.push(quarantineEntry(envelope, 'foreign-vehicle',
          `实物交回车辆 ${payload.vehicle} 与本单车辆 ${order.vehicle} 不一致`));
      }
    } else if (kind === 'area-resolution') {
      if (payload.rental !== rentalId) {
        quarantine.push(quarantineEntry(envelope, 'foreign-rental',
          `复核结论属于租赁单 ${payload.rental}`));
        continue;
      }
      resolutionsByArea.set(payload.area, {
        decision: payload.decision,
        observedAtMs: envelope.frame.observedAtMs,
        deliveryId: envelope.deliveryId,
      });
    }
  }

  const areas = buildAreas({
    profiles, inboundRows, outboundRows, statementsByArea, resolutionsByArea,
  });

  return {
    rentalId,
    vehicle: order.vehicle,
    departureScan: order.departure,
    inboundScan,
    handover,
    quarantine,
    lateEvidence,
    areas,
  };
}

function buildAreas({ profiles, inboundRows, outboundRows, statementsByArea, resolutionsByArea }) {
  const names = new Set([
    ...inboundRows.keys(), ...outboundRows.keys(),
    ...statementsByArea.keys(), ...resolutionsByArea.keys(),
  ]);
  const kindOf = area => (profiles.inspection.operationalAreas.includes(area) ? 'operational'
    : profiles.inspection.bodyAreas.includes(area) ? 'body' : 'unknown');

  return [...names].sort().map(area => {
    const inbound = mergeObservations(inboundRows.get(area) ?? [], profiles.scannerProfiles);
    const outbound = mergeObservations(outboundRows.get(area) ?? [], profiles.scannerProfiles);
    const calibrationComparable = compareCalibrations(
      outboundRows.get(area) ?? [], inboundRows.get(area) ?? [], profiles);
    const statements = statementsByArea.get(area) ?? [];
    const resolution = resolutionsByArea.get(area) ?? null;
    const disputed = statements.some(s => s.disputed);
    const outcome = decideOutcome({
      inbound, outbound, calibrationComparable, disputed, resolution,
    });
    return {
      area,
      kind: kindOf(area),
      outcome,
      calibrationComparable,
      inbound,
      outbound,
      statements,
      resolution,
      photos: collectPhotos(inbound, outbound, statements),
    };
  });
}

/**
 * 区域结论优先级（高到低）：
 * 1. 人工复核结论（released / liable）——系统从不自动定损；
 * 2. 客户争议且未复核 → disputed-open；
 * 3. 入库无可采信观察（含被遮挡、质量不达标）→ uncovered；
 * 4. 入库可采信但缺出库基线或校准断裂 → pending-reinspection；
 * 5. 双侧可采信且校准可比较 → verified-clean（仅表示证据链完整）。
 */
function decideOutcome({ inbound, outbound, calibrationComparable, disputed, resolution }) {
  if (resolution) return resolution.decision === 'liable' ? 'liable' : 'released';
  if (disputed) return 'disputed-open';
  if (!inbound.admissible) return 'uncovered';
  if (!outbound.admissible || !calibrationComparable) return 'pending-reinspection';
  return 'verified-clean';
}

/** 校准可比较：双侧都有观察，且任一出库/入库校准组合都登记过等价关系。 */
function compareCalibrations(outboundRows, inboundRows, profiles) {
  if (outboundRows.length === 0 || inboundRows.length === 0) return false;
  const equivalentCalibrationPairs = Object.values(profiles.scannerProfiles)
    .flatMap(profile => profile.equivalentCalibrationPairs ?? []);
  const outCalibs = new Set(outboundRows.map(o => o.calibration));
  const inCalibs = new Set(inboundRows.map(o => o.calibration));
  for (const left of outCalibs) {
    for (const right of inCalibs) {
      if (!calibrationsComparable(left, right, { equivalentCalibrationPairs })) return false;
    }
  }
  return true;
}

function toObservation(envelope) {
  const payload = envelope.frame.payload;
  return {
    source: envelope.frame.source,
    scan: payload.scan,
    vehicle: payload.vehicle,
    area: payload.area,
    calibration: payload.calibration,
    coverage: payload.coverage,
    depthMm: payload.depthMm ?? null,
    occluder: payload.occluder ?? null,
    photo: payload.photo ?? null,
    observedAtMs: envelope.frame.observedAtMs,
    deliveryId: envelope.deliveryId,
  };
}

function quarantineEntry(envelope, reason, detail) {
  return {
    deliveryId: envelope.deliveryId,
    frameKey: frameKey(envelope.frame),
    kind: envelope.frame.kind,
    reason,
    detail,
  };
}

function collectPhotos(inbound, outbound, statements) {
  const photos = [];
  for (const side of [outbound, inbound]) {
    for (const source of side.sources) {
      if (source.photo) photos.push({ index: source.photo, via: source.deliveryId });
    }
  }
  for (const statement of statements) {
    if (statement.photo) photos.push({ index: statement.photo, via: statement.deliveryId });
  }
  return photos;
}

/** 尚未闭环的区域（争议、缺区、待复验、已认定责任）。 */
export function openAreas(inspection) {
  return inspection.areas.filter(area => area.outcome !== 'verified-clean'
    && area.outcome !== 'released');
}
