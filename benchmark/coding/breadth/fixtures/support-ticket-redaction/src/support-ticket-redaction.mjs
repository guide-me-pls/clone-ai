export function forExport(ticket) {
  const { email, phone, ...publicTicket } = ticket;
  return publicTicket;
}
