export function parse(template) {
  return { type: "root", children: [{ type: "text", value: String(template) }] };
}
