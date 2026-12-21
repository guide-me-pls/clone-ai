const prices = {
  monthly: { starter: "$9", pro: "$19", enterprise: "$49" },
  annual: { starter: "$90", pro: "$190", enterprise: "$490" },
};
const toggle = document.querySelector("#billing-toggle");
toggle.addEventListener("click", () => {
  const annual = toggle.getAttribute("aria-pressed") !== "true";
  toggle.setAttribute("aria-pressed", String(annual));
  for (const card of document.querySelectorAll(".plan-card")) {
    const plan = card.dataset.plan;
    card.querySelector("[data-price]").textContent = annual ? prices.annual[plan] : prices.monthly[plan];
  }
});
