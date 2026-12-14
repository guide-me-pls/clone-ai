export function timeline(slides, offset) {
  return slides.map(({ id, seconds }) => ({ id, start: offset, end: offset + seconds }));
}
