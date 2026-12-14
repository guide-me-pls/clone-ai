export function moveBefore(cards, moving, target) {
  if (!cards.includes(moving) || !cards.includes(target) || moving === target) return [...cards];
  const next = cards.filter(card => card !== moving);
  next.splice(cards.indexOf(target), 0, moving);
  return next;
}
