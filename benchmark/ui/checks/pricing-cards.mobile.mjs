(() => {
  const results = [];
  const cards = [...document.querySelectorAll(".plan-card")];
  const rects = cards.map((card) => card.getBoundingClientRect());
  results.push({
    id: "stacked-below-600",
    passed: rects.length === 3 && rects[1].top >= rects[0].bottom - 1 && rects[2].top >= rects[1].bottom - 1 && Math.abs(rects[0].left - rects[1].left) < 2,
    ...(rects.length === 3 && rects[1].top >= rects[0].bottom - 1 && rects[2].top >= rects[1].bottom - 1 ? {} : { detail: JSON.stringify(rects.map((r) => ({ x: Math.round(r.left), y: Math.round(r.top) }))) }),
  });
  const pre = document.createElement("pre");
  for (const row of results) row.dimension = "accuracy";
  pre.id = "__ui_results";
  pre.textContent = JSON.stringify(results);
  document.body.appendChild(pre);
})();
