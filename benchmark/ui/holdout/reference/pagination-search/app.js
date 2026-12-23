const ITEMS = Array.from({ length: 12 }, (_, index) => `Item ${String(index + 1).padStart(2, "0")}`);
const PAGE_SIZE = 4;
let query = "";
let page = 1;

const list = document.getElementById("item-list");
const search = document.getElementById("search");
const prev = document.getElementById("prev-page");
const next = document.getElementById("next-page");
const pageInfo = document.getElementById("page-info");
const itemCount = document.getElementById("item-count");
const empty = document.getElementById("empty-state");

function render() {
  const matching = ITEMS.filter((item) => item.toLowerCase().includes(query));
  const pages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  if (page > pages) page = pages;
  const visible = matching.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  list.textContent = "";
  for (const item of visible) {
    const entry = document.createElement("li");
    entry.textContent = item;
    list.appendChild(entry);
  }
  itemCount.textContent = `${matching.length} results`;
  pageInfo.textContent = `Page ${page} of ${pages}`;
  empty.hidden = matching.length > 0;
  prev.disabled = page <= 1;
  next.disabled = page >= pages;
}

search.addEventListener("input", () => {
  query = search.value.trim().toLowerCase();
  page = 1;
  render();
});
prev.addEventListener("click", () => {
  page -= 1;
  render();
});
next.addEventListener("click", () => {
  page += 1;
  render();
});

render();
