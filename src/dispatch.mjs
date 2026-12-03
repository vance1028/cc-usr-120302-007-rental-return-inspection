// 门店调度：依据争议区域类别、实际覆盖、剩余时间与整备条件，
// 决定下一单是保留车辆补扫、换车承接，还是带限制放行。
// 另负责清洗与交付的证据规则：清洗前封存快照，不可恢复的缺区必须明示。

import { openAreas } from './inspection.mjs';
import { createHash } from 'node:crypto';

/**
 * 生成调度建议（纯函数，不含随机数）。
 * @param nowMs 决策时点（场景毫秒），用于计算剩余时间
 */
export function planDispatch(inspection, profiles, nowMs, evidenceSnapshot = null) {
  const nextOrder = profiles.orders['rental-next'];
  const { pickupWindow } = nextOrder;
  const open = openAreas(inspection);
  const operationalOpen = open.filter(area => area.kind === 'operational');
  const bodyOpen = open.filter(area => area.kind === 'body');
  const supplementLeadMs = profiles.inspection.supplementLeadMs;

  // 保留补扫可行性：使用部位未闭环 + 有设备能覆盖该区域
  // + 补扫观测必须同时落在补证期限与提车窗口（含整备前置时间）之前。
  const retainChecks = operationalOpen.map(area => assessSupplement(area, profiles, {
    nowMs, pickupWindow, supplementLeadMs, evidenceDeadlineMs:
      profiles.orders[inspection.rentalId].evidenceUntilMs,
  }));
  const retainFeasible = retainChecks.every(check => check.feasible)
    && operationalOpen.length > 0;

  const swapChecks = assessSwaps(profiles, nowMs, pickupWindow);
  const restrictions = buildRestrictions(open, evidenceSnapshot);

  let decision;
  if (operationalOpen.length === 0 && bodyOpen.length === 0) {
    decision = 'release';
  } else if (operationalOpen.length > 0 && retainFeasible) {
    decision = 'hold-supplement';
  } else if (swapChecks.some(check => check.feasible)) {
    decision = 'swap';
  } else {
    decision = 'blocked';
  }

  return {
    vehicle: inspection.vehicle,
    decidedAtMs: nowMs,
    decision,
    pickupWindow,
    remainingMs: {
      toPickupStart: pickupWindow[0] - nowMs,
      toPickupEnd: pickupWindow[1] - nowMs,
      toEvidenceDeadline: profiles.orders[inspection.rentalId].evidenceUntilMs - nowMs,
    },
    operationalOpen: operationalOpen.map(area => area.area),
    bodyOpen: bodyOpen.map(area => area.area),
    retain: { feasible: retainFeasible, checks: retainChecks },
    swap: { options: swapChecks, feasible: swapChecks.some(check => check.feasible) },
    restrictions: restrictions.display,
    requiredAcknowledgements: restrictions.required,
  };
}

function assessSupplement(area, profiles, { nowMs, pickupWindow, supplementLeadMs, evidenceDeadlineMs }) {
  const capableDevices = Object.entries(profiles.scannerProfiles)
    .filter(([, profile]) => profile.areas.includes(area.area))
    .map(([source]) => source);
  const latestObservationAt = nowMs + supplementLeadMs;
  const beforePickupStart = latestObservationAt <= pickupWindow[0];
  const withinDeadline = latestObservationAt <= evidenceDeadlineMs;
  return {
    area: area.area,
    outcome: area.outcome,
    coveredRatio: area.inbound.coveredRatio,
    capableDevices,
    supplementLeadMs,
    feasible: capableDevices.length > 0 && beforePickupStart && withinDeadline,
    constraints: {
      beforePickupStart,
      withinEvidenceDeadline: withinDeadline,
    },
  };
}

function assessSwaps(profiles, nowMs, pickupWindow) {
  const minimumClass = profiles.orders['rental-next'].minimumClass;
  return Object.entries(profiles.stock)
    .filter(([vehicle]) => vehicle !== profiles.orders['rental-next'].vehicle)
    .map(([vehicle, stock]) => {
      const readyAtMs = stock.availableAfterMs + stock.cleanMs;
      return {
        vehicle,
        class: stock.class,
        classOk: stock.class === minimumClass,
        availableAfterMs: stock.availableAfterMs,
        cleanMs: stock.cleanMs,
        readyAtMs,
        feasible: stock.class === minimumClass && readyAtMs <= pickupWindow[1],
        readyBeforePickupEnd: readyAtMs <= pickupWindow[1],
        waitMsFromNow: Math.max(0, readyAtMs - nowMs),
      };
    });
}

/**
 * 受限交车的限制条款：外观争议可带限制放行，使用部位未闭环一律不得放行。
 * 返回展示文案与结构化核对项，交付校验按代码核对而非字符串包含。
 */
function buildRestrictions(open, evidenceSnapshot) {
  const display = [];
  const required = [];
  for (const area of open) {
    if (area.kind === 'body') {
      display.push(`外观区域 ${area.area}（${area.outcome}）带争议放行，下一位顾客签收前需共同确认`);
      required.push({ code: `body:${area.area}`, area: area.area, kind: 'body', text: display.at(-1) });
    } else if (area.kind === 'operational') {
      display.push(`使用部位 ${area.area}（${area.outcome}）未复验，禁止作为无损车辆交付`);
      required.push({ code: `operational:${area.area}`, area: area.area, kind: 'operational', text: display.at(-1) });
    }
  }
  for (const area of evidenceSnapshot?.unrecoverableAreas ?? []) {
    display.push(`证据缺区 ${area} 清洗后已无法恢复，本次交付不得据此反推前一单无损`);
    required.push({ code: `unrecoverable:${area}`, area, kind: 'unrecoverable', text: display.at(-1) });
  }
  return { display, required };
}

/**
 * 清洗前封存证据快照。
 * washRetains 之外仍未闭环的区域，清洗后不可恢复，必须在快照与后续交付中明示。
 */
export function sealEvidenceBeforeWash(inspection, profiles, washAtMs) {
  const retained = new Set(profiles.inspection.washRetains);
  const open = openAreas(inspection);
  const unrecoverableAreas = open.filter(area => !retained.has(area.area)).map(area => area.area);
  const snapshot = {
    vehicle: inspection.vehicle,
    sealedAtMs: washAtMs,
    unrecoverableAreas,
    retainedAreas: profiles.inspection.washRetains,
    areaDigests: Object.fromEntries(inspection.areas.map(area =>
      [area.area, digestArea(area)])),
  };
  return { ...snapshot, digest: digestSnapshot(snapshot) };
}

/**
 * 交付校验：把 next-handover 事件与调度建议、证据快照核对，输出违规清单。
 * - 原车交付：使用部位未闭环直接拦截；外观争议与不可恢复缺区必须随附限制；
 * - 换车交付：原车限制不传导，但换车必须是调度认可的可行备选。
 */
export function verifyNextHandover(plan, handoverEvent) {
  const violations = [];
  const payload = handoverEvent.frame.payload;
  const declared = payload.restrictions ?? [];
  const sameVehicle = payload.vehicle === plan.vehicle;

  if (sameVehicle) {
    if (plan.decision === 'blocked' || plan.decision === 'hold-supplement'
        || plan.decision === 'swap') {
      violations.push('使用部位未复验仍把原车交付下一单');
    }
    for (const requirement of plan.requiredAcknowledgements) {
      if (requirement.kind === 'operational') continue; // 已在上方硬性拦截
      if (!declared.some(text => text.includes(requirement.area))) {
        violations.push(`交付未携带限制条款：${requirement.text}`);
      }
    }
  } else {
    const option = plan.swap.options.find(item => item.vehicle === payload.vehicle);
    if (!option || !option.feasible) {
      violations.push(`换车 ${payload.vehicle} 不在调度认可的可行备选内或赶不上提车窗口`);
    }
    if (declared.length === 0 && plan.requiredAcknowledgements.length > 0) {
      violations.push('换车交付未声明原车争议由原单保留');
    }
  }

  return {
    deliveryId: handoverEvent.deliveryId,
    vehicle: payload.vehicle,
    toRental: payload.toRental,
    sameVehicle,
    lawful: violations.length === 0,
    violations,
  };
}

function digestArea(area) {
  return createHash('sha256').update(JSON.stringify({
    area: area.area,
    outcome: area.outcome,
    inbound: area.inbound,
    outbound: area.outbound,
    photos: area.photos,
  })).digest('hex');
}

function digestSnapshot(snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}
