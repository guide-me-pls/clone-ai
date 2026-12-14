export function readEvent(row) {
  const type = row.type === "sent" || row.type === "opened" ? row.type : "unknown";
  return { id: row.id, type };
}
