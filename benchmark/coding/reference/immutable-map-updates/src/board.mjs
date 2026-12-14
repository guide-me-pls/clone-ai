export function updateBoard(board, id, move) {
  return {
    ...board,
    cards: board.cards.map((card) => card.id === id ? {
      ...card,
      ...(Object.hasOwn(move, "lane") ? { lane: move.lane } : {}),
      ...(Object.hasOwn(move, "title") ? { title: move.title } : {}),
    } : card),
  };
}
