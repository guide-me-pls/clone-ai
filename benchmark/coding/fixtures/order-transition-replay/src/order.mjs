export function transitionOrder(state, event) {
  if (state === "draft" && event === "pay") return "paid";
  if (state === "draft" && event === "cancel") return "cancelled";
  if (state === "paid" && event === "ship") return "shipped";
  throw new Error("invalid transition");
}
