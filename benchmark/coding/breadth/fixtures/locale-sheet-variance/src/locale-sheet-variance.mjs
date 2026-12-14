export function variance(planRows, actualRows) {
  return actualRows.map(({ code, actual }, index) => {
    const planned = planRows[index]?.planned ?? null;
    return { code, actual, planned, delta: planned === null ? null : actual - planned };
  });
}
