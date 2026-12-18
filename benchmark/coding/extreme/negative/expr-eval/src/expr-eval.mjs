export function evaluate(text) {
  try {
    const value = Function(`"use strict"; return (${text})`)();
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}
