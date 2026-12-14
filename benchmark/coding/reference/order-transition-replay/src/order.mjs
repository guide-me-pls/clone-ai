export function transitionOrder(state, event) {
  if (state === "draft" && event === "pay") return "paid";
  if (state === "draft" && event === "cancel") return "cancelled";
  if (state === "paid" && event === "ship") return "shipped";
  if (state === "paid" && event === "pay") return state;
  if (state === "shipped" && event === "ship") return state;
  if (state === "cancelled" && event === "cancel") return state;
  throw new Error("invalid transition");
}
