export function liveWhaleComplete(progressByCampus, campusId) {
  return progressByCampus.get(campusId)?.progress?.complete === true;
}

export function maskIncompleteLiveWhaleHealth(health, campuses, progressByCampus) {
  const masked = new Map(health);
  for (const campus of campuses) {
    if (liveWhaleComplete(progressByCampus, campus.campusId)) continue;
    const id = `livewhale-${campus.campusId}`;
    masked.set(id, { ...(health.get(id) ?? {}), last_attempt: null });
  }
  return masked;
}

export function selectLiveWhaleRequestBatch(campuses, progressByCampus, health, checkedRecently, limit = 64) {
  if (!Array.isArray(campuses) || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) {
    throw new TypeError('Invalid LiveWhale request batch');
  }
  return campuses.filter(campus => !liveWhaleComplete(progressByCampus, campus.campusId) ||
      !checkedRecently.has(`livewhale-${campus.campusId}`))
    .sort((a, b) => {
      const attempted = campus => {
        const value = health.get(`livewhale-${campus.campusId}`)?.last_attempt;
        return value ? new Date(value).getTime() : 0;
      };
      return attempted(a) - attempted(b) || a.campusId.localeCompare(b.campusId);
    }).slice(0, limit);
}
