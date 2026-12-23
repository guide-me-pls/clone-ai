(() => {
  const results = [];
  const check = (id, fn) => {
    let value;
    try { value = fn(); } catch (error) { value = error instanceof Error ? error.message : String(error); }
    results.push(value === true ? { id, passed: true } : { id, passed: false, detail: String(value) });
  };
  const cards = [...document.querySelectorAll(".plan-card")];
  check("three-plans", () => cards.length === 3 || `found ${cards.length} .plan-card elements`);
  check("plan-names", () => ["starter", "pro", "enterprise"].every((plan) => cards.some((card) => card.dataset.plan === plan)) || "missing a data-plan value");
  check("monthly-prices", () => {
    const prices = Object.fromEntries(cards.map((card) => [card.dataset.plan, card.querySelector("[data-price]")?.textContent ?? ""]));
    return (prices.starter.includes("9") && prices.pro.includes("19") && prices.enterprise.includes("49")) || JSON.stringify(prices);
  });
  check("featured-is-pro", () => document.querySelector(".plan-card.featured")?.dataset.plan === "pro" || "featured card is not pro");
  check("toggle-annual", () => {
    const toggle = document.querySelector("#billing-toggle");
    if (!toggle) return "missing #billing-toggle";
    toggle.click();
    const prices = Object.fromEntries(cards.map((card) => [card.dataset.plan, card.querySelector("[data-price]")?.textContent ?? ""]));
    const pressed = toggle.getAttribute("aria-pressed") === "true";
    return (pressed && prices.starter.includes("90") && prices.pro.includes("190") && prices.enterprise.includes("490")) || JSON.stringify({ pressed, prices });
  });
  check("accessible-buttons", () => cards.length === 3 && cards.every((card) => {
    const button = card.querySelector("button");
    return button !== null && (button.textContent ?? "").trim().length > 0;
  }) || "a plan card has no named button");
  const DIM = { "three-plans": "accuracy", "plan-names": "format", "monthly-prices": "accuracy", "featured-is-pro": "format", "toggle-annual": "accuracy", "accessible-buttons": "relevance" };
  for (const row of results) row.dimension = DIM[row.id] ?? "accuracy";
  const pre = document.createElement("pre");
  pre.id = "__ui_results";
  pre.textContent = JSON.stringify(results);
  document.body.appendChild(pre);
})();
