export function allocate(stock, orders) {
  return orders.map(({ id, quantity }) => {
    const shipped = Math.min(stock, quantity);
    return { id, shipped, backordered: quantity - shipped };
  });
}
