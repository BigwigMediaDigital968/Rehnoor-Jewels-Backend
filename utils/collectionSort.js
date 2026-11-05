// Shopify-style product ordering for a collection.
//   manual       → the admin's drag-and-drop order (position in Collection.products[])
//   created-desc → newest first        created-asc → oldest first
//   name-asc     → A–Z                 name-desc   → Z–A
//   price-asc    → low to high         price-desc  → high to low

const PRODUCT_SORT_OPTIONS = [
  "manual",
  "created-desc",
  "created-asc",
  "name-asc",
  "name-desc",
  "price-asc",
  "price-desc",
];

const byName = (a, b) =>
  String(a.name || "").localeCompare(String(b.name || ""), undefined, {
    sensitivity: "base",
    numeric: true,
  });
const time = (p) => new Date(p.createdAt || 0).getTime();

/**
 * Returns a new, sorted array. `manualIds` is Collection.products (ids in the
 * admin's order); it is the tie-breaker for every mode so results are stable,
 * and products missing from it go last.
 */
function sortCollectionProducts(products, mode = "manual", manualIds = []) {
  const pos = new Map(manualIds.map((id, i) => [String(id), i]));
  const manual = (a, b) =>
    (pos.get(String(a._id)) ?? Infinity) - (pos.get(String(b._id)) ?? Infinity);

  const cmp = {
    manual,
    "created-desc": (a, b) => time(b) - time(a),
    "created-asc": (a, b) => time(a) - time(b),
    "name-asc": byName,
    "name-desc": (a, b) => byName(b, a),
    "price-asc": (a, b) => (a.price ?? 0) - (b.price ?? 0),
    "price-desc": (a, b) => (b.price ?? 0) - (a.price ?? 0),
  }[mode];

  const primary = cmp || manual;
  return [...products].sort((a, b) => primary(a, b) || manual(a, b));
}

module.exports = { PRODUCT_SORT_OPTIONS, sortCollectionProducts };
