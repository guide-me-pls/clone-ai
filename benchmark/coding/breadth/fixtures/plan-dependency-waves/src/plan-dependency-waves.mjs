export function waves(steps) {
  return steps.length === 0 ? [] : [steps.map(step => step.id)];
}
