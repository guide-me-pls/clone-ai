import { parse } from "./parse.mjs";
import { renderNodes } from "./render.mjs";

export function render(template, context) {
  return renderNodes(parse(String(template)).children, [{ value: context ?? {} }]);
}
