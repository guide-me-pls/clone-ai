(() => {
  const results = [];
  const check = (id, fn) => {
    let value;
    try { value = fn(); } catch (error) { value = error instanceof Error ? error.message : String(error); }
    results.push(value === true ? { id, passed: true } : { id, passed: false, detail: String(value) });
  };
  const input = document.querySelector("#new-todo");
  const add = document.querySelector("#add-todo");
  const list = document.querySelector("#todo-list");
  const count = document.querySelector("#item-count");
  const addItem = (text) => { input.value = text; add.click(); };
  check("add-two", () => { addItem("alpha"); addItem("beta"); return list.querySelectorAll("li").length === 2 || `li count ${list.querySelectorAll("li").length}`; });
  check("count-unchecked", () => count.textContent.trim() === "2 items left" || `count text ${JSON.stringify(count.textContent)}`);
  check("toggle-updates-count", () => { list.querySelector("li input[type=checkbox]").click(); return count.textContent.trim() === "1 item left" || `count text ${JSON.stringify(count.textContent)}`; });
  check("filter-active", () => {
    document.querySelector('[data-filter="active"]').click();
    const visible = [...list.querySelectorAll("li")];
    if (visible.length !== 1) return `active shows ${visible.length} items`;
    document.querySelector('[data-filter="all"]').click();
    return true;
  });
  check("filter-done", () => {
    document.querySelector('[data-filter="done"]').click();
    const visible = [...list.querySelectorAll("li")];
    document.querySelector('[data-filter="all"]').click();
    return visible.length === 1 || `done shows ${visible.length} items`;
  });
  check("delete-item", () => {
    list.querySelector("li button").click();
    return list.querySelectorAll("li").length === 1 || `after delete ${list.querySelectorAll("li").length}`;
  });
  check("persisted-localstorage", () => {
    const stored = JSON.parse(localStorage.getItem("todos") ?? "null");
    return Array.isArray(stored) && stored.length === 1 || `stored ${localStorage.getItem("todos")}`;
  });
  const DIM = { "add-two": "accuracy", "count-unchecked": "format", "toggle-updates-count": "accuracy", "filter-active": "accuracy", "filter-done": "accuracy", "delete-item": "accuracy", "persisted-localstorage": "format" };
  for (const row of results) row.dimension = DIM[row.id] ?? "accuracy";
  const pre = document.createElement("pre");
  pre.id = "__ui_results";
  pre.textContent = JSON.stringify(results);
  document.body.appendChild(pre);
})();
