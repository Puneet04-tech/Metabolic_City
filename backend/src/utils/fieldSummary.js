/**
 * Summarize a field crew's open and recently resolved tasks.
 * Missing timestamps do not produce a fake zero duration.
 */
export function buildFieldSummary({
  openTasks = [],
  resolvedTasks = [],
  staleHours = 72,
  now = Date.now(),
} = {}) {
  const byStatus = {};
  for (const task of openTasks) {
    const status = task.status || 'UNKNOWN';
    byStatus[status] = (byStatus[status] || 0) + 1;
  }
  const stale = openTasks.filter((task) => {
    const detectedAt = task.detectedAt ? new Date(task.detectedAt).getTime() : 0;
    return detectedAt > 0 && now - detectedAt > staleHours * 60 * 60 * 1000;
  }).length;
  const durations = resolvedTasks
    .map((task) => {
      const end = task.resolvedAt ? new Date(task.resolvedAt).getTime() : 0;
      const start = task.dispatchedAt
        ? new Date(task.dispatchedAt).getTime()
        : task.detectedAt
          ? new Date(task.detectedAt).getTime()
          : 0;
      return end > start && start > 0 ? (end - start) / 60000 : null;
    })
    .filter((minutes) => minutes !== null);
  const averageResolutionMinutes = durations.length
    ? Math.round(durations.reduce((sum, minutes) => sum + minutes, 0) / durations.length)
    : null;

  return {
    generatedAt: new Date(now).toISOString(),
    staleHours,
    open: {
      total: openTasks.length,
      stale,
      byStatus,
    },
    resolvedLast30Days: resolvedTasks.length,
    averageResolutionMinutes,
    fastestResolutionMinutes: durations.length ? Math.round(Math.min(...durations)) : null,
  };
}
