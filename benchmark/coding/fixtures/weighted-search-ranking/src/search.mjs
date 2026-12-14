export function findDocuments(query, documents) {
  const word = query.trim().toLowerCase();
  return word === "" ? [] : documents.filter(({ title, body }) => (
    title.toLowerCase().includes(word) || body.toLowerCase().includes(word)
  )).map(({ id }) => id);
}
