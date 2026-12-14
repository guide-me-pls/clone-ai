const canonical = new Map([
  ["sent", "sent"], ["mail_sent", "sent"], ["email.sent", "sent"],
  ["opened", "opened"], ["mail_opened", "opened"], ["email.opened", "opened"],
]);

export function canonicalType(type) {
  return canonical.get(type.trim().toLowerCase()) ?? "unknown";
}
