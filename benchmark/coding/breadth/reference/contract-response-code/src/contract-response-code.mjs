import { category } from './reply-category.mjs';

export function view(response) {
  return { category: category(response.status), message: response.message };
}
