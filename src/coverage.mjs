// 覆盖、质量与校准可比较性。
// 规则来源 docs/capture.md：coverage 是设备自报的可信覆盖比例；
// 更换校准后若没有等价关系，只能保留观察，不能对新旧深度直接作差。

/**
 * 两条校准是否可比较。
 * 相同校准天然可比较；不同校准必须由档案显式登记为等价对（双向都认）。
 */
export function calibrationsComparable(left, right, profile) {
  if (left === right) return true;
  const pairs = profile.equivalentCalibrationPairs ?? [];
  return pairs.some(pair =>
    (pair[0] === left && pair[1] === right)
    || (pair[0] === right && pair[1] === left));
}

/**
 * 单条扫描观察是否达到该设备的可信质量门槛。
 * 只核对设备区域归属与覆盖质量；校准是否与当前/对侧可比较是独立维度，
 * 由检验层另行判断——否则旧校准下采集的出库基线会被错误地全部拒绝。
 */
export function isAdmissible(observation, scannerProfiles) {
  const profile = scannerProfiles[observation.source];
  if (!profile) return false;
  if (!profile.areas.includes(observation.area)) return false;
  const floor = profile.qualityFloor ?? 0;
  return typeof observation.coverage === 'number'
    && observation.coverage >= floor;
}

/**
 * 合并同一区域的多条观察：
 * - 可信覆盖取各观察最大值。缺失区域不能被“测不到”冒充无损，
 *   所以绝不把覆盖相加；取最大值是最保守、最少夸大的合成方式；
 * - 只要存在一条达标观察即视为可采信，并保留全部来源供溯源。
 */
export function mergeObservations(observations, scannerProfiles) {
  let coveredRatio = 0;
  let admissible = false;
  for (const observation of observations) {
    if (typeof observation.coverage === 'number') {
      coveredRatio = Math.max(coveredRatio, observation.coverage);
    }
    if (isAdmissible(observation, scannerProfiles)) admissible = true;
  }
  return {
    coveredRatio: Number(coveredRatio.toFixed(4)),
    uncoveredRatio: Number((1 - coveredRatio).toFixed(4)),
    admissible,
    sources: observations.map(observation => ({
      source: observation.source,
      calibration: observation.calibration,
      coverage: observation.coverage,
      depthMm: observation.depthMm ?? null,
      occluder: observation.occluder ?? null,
      photo: observation.photo ?? null,
      scan: observation.scan,
      observedAtMs: observation.observedAtMs,
      deliveryId: observation.deliveryId,
      admissible: isAdmissible(observation, scannerProfiles),
    })),
  };
}
