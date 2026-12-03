// 场景编排：把投递流按接收时刻逐点重放为完整还车轨迹。
// 不读取系统时钟、不随机、不访问网络——同样的 NDJSON 与档案必然产出同样的轨迹。
// 关键原则：交车回执、调度建议都只使用“该时点之前已接收”的证据，
// 晚到的补扫只能产生修订版回执，不能改写交车时刻已经发出的版本。

import { ingestEnvelopes } from './capture.mjs';
import { buildInspection } from './inspection.mjs';
import { buildReceipts, formatMoney } from './receipt.mjs';
import { planDispatch, sealEvidenceBeforeWash, verifyNextHandover } from './dispatch.mjs';

export function runSimulation(envelopes, profiles, rentalId = 'rental-out') {
  const { events, retries } = ingestEnvelopes(envelopes);
  const ordered = [...events].sort((a, b) => a.receivedAtMs - b.receivedAtMs);

  const washSnapshots = [];
  const plans = [];
  const dispatchActions = [];
  const handoverChecks = [];
  const milestones = [];
  let handoverDone = false;
  let areaSignature = null;

  // 逐时点重放：每个业务事件只基于当时已到达的投递做判断。
  for (let index = 0; index < ordered.length; index++) {
    const envelope = ordered[index];
    const { kind, payload } = envelope.frame;
    const visible = ordered.slice(0, index + 1);
    const inspection = buildInspection(visible, profiles, rentalId);
    const ledger = buildReceipts(visible, inspection, profiles);
    const latestSnapshot = washSnapshots[washSnapshots.length - 1] ?? null;

    if (kind === 'scan-area' && handoverDone && payload.vehicle === inspection.vehicle) {
      // 交车后到达的扫描证据：区域状态一旦变化，自动签发修订版回执。
      const signature = JSON.stringify(inspection.areas
        .map(area => [area.area, area.outcome, area.inbound.coveredRatio]));
      if (areaSignature !== null && signature !== areaSignature) {
        milestones.push({
          atMs: envelope.receivedAtMs,
          type: 'revision',
          event: 'scan-area',
          changedDeliveryId: envelope.deliveryId,
          receipt: ledger.current,
        });
      }
      areaSignature = signature;
    }

    if (!['handover', 'hold-decision', 'counter-charge', 'area-resolution',
      'wash', 'dispatch-action', 'next-handover'].includes(kind)) {
      continue;
    }
    if (kind === 'handover' && payload.vehicle === inspection.vehicle) {
      handoverDone = true;
      areaSignature = JSON.stringify(inspection.areas
        .map(area => [area.area, area.outcome, area.inbound.coveredRatio]));
      milestones.push({
        atMs: envelope.receivedAtMs,
        type: 'handover',
        receipt: ledger.current,
        plan: planDispatch(inspection, profiles, envelope.receivedAtMs, latestSnapshot),
      });
    } else if (['hold-decision', 'counter-charge', 'area-resolution'].includes(kind)
      && payload.rental === rentalId) {
      milestones.push({
        atMs: envelope.receivedAtMs,
        type: 'revision',
        event: kind,
        receipt: ledger.current,
      });
    } else if (kind === 'wash' && payload.vehicle === inspection.vehicle) {
      washSnapshots.push(sealEvidenceBeforeWash(
        inspection, profiles, envelope.frame.observedAtMs));
    } else if (kind === 'dispatch-action' && payload.vehicle === inspection.vehicle) {
      const plan = planDispatch(inspection, profiles, envelope.receivedAtMs, latestSnapshot);
      plans.push(plan);
      const matches = payload.action === plan.decision
        || (payload.action === 'swap' && plan.decision === 'blocked' && plan.swap.feasible);
      dispatchActions.push({
        deliveryId: envelope.deliveryId,
        action: payload.action,
        swapVehicle: payload.swapVehicle ?? null,
        planDecision: plan.decision,
        consistent: matches,
      });
    } else if (kind === 'next-handover') {
      const plan = planDispatch(inspection, profiles, envelope.receivedAtMs, latestSnapshot);
      plans.push(plan);
      handoverChecks.push(verifyNextHandover(plan, envelope));
    }
  }

  // 最终视图：基于全部投递，供柜台结案与顾客查看最新修订。
  const finalInspection = buildInspection(ordered, profiles, rentalId);
  const finalLedger = buildReceipts(ordered, finalInspection, profiles);
  const finalSnapshot = washSnapshots[washSnapshots.length - 1] ?? null;
  if (plans.length === 0 && finalInspection.handover) {
    plans.push(planDispatch(
      finalInspection, profiles, finalInspection.handover.receivedAtMs, finalSnapshot));
  }

  const finalReceipt = finalLedger.current;
  const handoverMilestone = milestones.find(milestone => milestone.type === 'handover');
  const revisionMilestones = milestones.filter(milestone => milestone.type === 'revision');
  const summary = {
    rentalId,
    vehicle: finalInspection.vehicle,
    handoverCompleted: finalInspection.handover !== null,
    keysReturned: finalInspection.handover?.keys ?? false,
    quarantined: finalInspection.quarantine.length,
    lateEvidence: finalInspection.lateEvidence.length,
    areaOutcomes: Object.fromEntries(
      finalInspection.areas.map(area => [area.area, area.outcome])),
    receiptVersions: finalLedger.versions.length,
    handoverReceiptVersion: handoverMilestone?.receipt.version ?? null,
    revisionsIssued: revisionMilestones.length,
    deposit: finalReceipt.deposit,
    currentDecision: plans[plans.length - 1]?.decision ?? null,
    washSealed: washSnapshots.map(snapshot => ({
      digest: snapshot.digest,
      unrecoverableAreas: snapshot.unrecoverableAreas,
    })),
    handoverLawful: handoverChecks.length
      ? handoverChecks.every(check => check.lawful)
      : null,
  };

  return {
    retries,
    inspection: finalInspection,
    receipts: finalLedger,
    milestones,
    customerNotice: {
      rentalId,
      vehicle: finalInspection.vehicle,
      handoverLines: handoverMilestone?.receipt.notices ?? [],
      latestLines: finalReceipt.notices,
      depositText: `确认费用 ${formatMoney(finalReceipt.deposit.confirmedMinor)}，`
        + `争议预留 ${formatMoney(finalReceipt.deposit.heldMinor)}，`
        + `可释放 ${formatMoney(finalReceipt.deposit.releasableMinor)}`,
      receiptDigest: finalReceipt.digest,
      receiptVersion: finalReceipt.version,
    },
    washSnapshots,
    plans,
    dispatchActions,
    handoverChecks,
    summary,
  };
}
