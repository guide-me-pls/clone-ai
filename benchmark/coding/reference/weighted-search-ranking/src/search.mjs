const words = (text) => new Set(text.toLowerCase().split(/\s+/).filter(Boolean));

export function findDocuments(query, documents) {
  const terms = words(query);
  return documents.map(({ id, title, body }) => {
    const titleWords = words(title);
    const bodyWords = words(body);
    let score = 0;
    for (const term of terms) {
      if (titleWords.has(term)) score += 3;
      if (bodyWords.has(term)) score += 1;
    }
    return { id, score };
  }).filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score)
    .map(({ id }) => id);
}
