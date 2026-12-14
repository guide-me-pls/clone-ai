export function nextFocus(controls, opener, fallback) {
  const available = controls.filter(control => !control.disabled);
  return available.find(control => control.id === opener)?.id
    ?? available.find(control => control.id === fallback)?.id ?? available[0]?.id ?? null;
}
