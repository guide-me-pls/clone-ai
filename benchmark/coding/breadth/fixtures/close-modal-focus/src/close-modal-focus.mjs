export function nextFocus(controls, opener, fallback) {
  return controls.find(control => control.id === opener)?.id ?? controls[0]?.id ?? null;
}
