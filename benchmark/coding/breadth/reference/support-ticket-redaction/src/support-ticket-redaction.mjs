export function forExport(ticket) {
  const { email, phone, ...publicTicket } = ticket;
  if (publicTicket.contact != null) {
    const { email, phone, ...publicContact } = publicTicket.contact;
    publicTicket.contact = publicContact;
  }
  return publicTicket;
}
