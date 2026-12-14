export function timeline(slides, offset) {
  let time = offset;
  return slides.filter(slide => slide.hidden !== true).map(({ id, seconds }) => {
    const start = time;
    time += seconds;
    return { id, start, end: time };
  });
}
