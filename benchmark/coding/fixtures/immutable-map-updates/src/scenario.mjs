import { updateBoard } from "./board.mjs";

export function inspectUpdate(board, id, move) {
  const after = updateBoard(board, id, move);
  return { after, original: board };
}
