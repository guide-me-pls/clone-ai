export function allocate(stock, orders) {
  let remaining = stock;
  return orders.map(({ id, quantity }) => {
    const shipped = Math.min(remaining, quantity);
    remaining -= shipped;
    return { id, shipped, backordered: quantity - shipped };
  });
}
