export function variance(planRows, actualRows) {
  const plannedAmounts = new Map(planRows.map(({ code, planned }) => [code, planned]));
  return actualRows.map(({ code, actual }) => {
    const planned = plannedAmounts.get(code) ?? null;
    return { code, actual, planned, delta: planned === null ? null : actual - planned };
  });
}
