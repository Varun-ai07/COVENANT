export function total(items) {
  // A real build has to reject this file: the call below is missing its paren.
  return items.reduce((sum, item) => sum + item.price, 0;
}
