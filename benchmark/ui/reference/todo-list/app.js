let todos = [];
let filter = "all";
const list = document.querySelector("#todo-list");
const count = document.querySelector("#item-count");
const input = document.querySelector("#new-todo");
function save() { localStorage.setItem("todos", JSON.stringify(todos)); }
function render() {
  list.innerHTML = "";
  for (const todo of todos) {
    if (filter === "active" && todo.done) continue;
    if (filter === "done" && !todo.done) continue;
    const li = document.createElement("li");
    li.className = todo.done ? "done" : "";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = todo.done;
    box.setAttribute("aria-label", `Toggle ${todo.text}`);
    box.addEventListener("change", () => { todo.done = box.checked; save(); render(); });
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = todo.text;
    const del = document.createElement("button");
    del.textContent = "Delete";
    del.addEventListener("click", () => { todos = todos.filter((item) => item !== todo); save(); render(); });
    li.append(box, label, del);
    list.append(li);
  }
  const left = todos.filter((todo) => !todo.done).length;
  count.textContent = `${left} item${left === 1 ? "" : "s"} left`;
}
document.querySelector("#add-todo").addEventListener("click", () => {
  const text = input.value.trim();
  if (text === "") return;
  todos.push({ text, done: false });
  input.value = "";
  save();
  render();
});
for (const button of document.querySelectorAll("[data-filter]")) {
  button.addEventListener("click", () => { filter = button.dataset.filter; render(); });
}
render();
