// Prepaid (online payment) discount in ₹, taken off Razorpay orders.
// Set PREPAID_DISCOUNT in .env (0 turns it off). Default ₹100.
// The storefront reads this value from GET /api/coupons/available so the
// banners always match what checkout actually charges.
function getPrepaidDiscount() {
  const raw = process.env.PREPAID_DISCOUNT;
  const n = raw === undefined || raw === "" ? 100 : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

// Never take the order below ₹1 (Razorpay needs a positive amount)
function prepaidDiscountFor(amountBefore) {
  const d = getPrepaidDiscount();
  return Math.max(0, Math.min(d, Math.floor(amountBefore) - 1));
}

module.exports = { getPrepaidDiscount, prepaidDiscountFor };
