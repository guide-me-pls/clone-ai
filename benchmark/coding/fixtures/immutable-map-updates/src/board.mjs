export function updateBoard(board, id, move) {
  const card = board.cards.find((entry) => entry.id === id);
  if (card && move.lane !== undefined) card.lane = move.lane;
  return board;
}
