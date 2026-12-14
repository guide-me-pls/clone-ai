export function agreement(left, right) {
  const compared = Math.min(left.length, right.length);
  const matched = left.slice(0, compared).filter((row, index) => row.rating === right[index].rating).length;
  return { matched, compared, rate: compared === 0 ? null : matched / compared };
}
