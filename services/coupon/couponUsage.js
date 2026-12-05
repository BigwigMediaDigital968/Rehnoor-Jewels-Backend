// services/coupon/couponUsage.js
//
// Records a coupon redemption for an order: +1 usageCount and a usage log.
// Call it only once the order is real: COD when it's placed, prepaid when the
// payment is confirmed (verify call or Razorpay webhook). Unpaid / abandoned
// Razorpay orders therefore never use up a coupon.
//
// Idempotent per order, so verify + webhook both calling it is safe.
// Uses the discount already validated and frozen on the order (order.coupon),
// so nothing is recalculated here.

const Coupon = require("../../model/coupon/couponModal");

async function recordCouponUsage(order) {
  const snap = order?.coupon;
  if (!snap?.code) return null;

  const query = snap.couponId
    ? { _id: snap.couponId }
    : { code: snap.code.toUpperCase().trim() };

  try {
    // Atomic: only matches if this order isn't logged yet
    const updated = await Coupon.findOneAndUpdate(
      { ...query, "usageLogs.order": { $ne: order._id } },
      {
        $inc: { usageCount: 1 },
        $push: {
          usageLogs: {
            order: order._id,
            user: order.customer || null,
            email: (order.customerEmail || "").toLowerCase(),
            discountAmount: snap.discountAmount || 0,
            orderTotal: order.pricing?.total ?? null,
            usedAt: new Date(),
          },
        },
      },
      { new: true },
    );
    return updated;
  } catch (err) {
    console.error(
      `[Coupon] Usage record failed for order ${order.orderNumber || order._id}:`,
      err.message,
    );
    return null;
  }
}

module.exports = { recordCouponUsage };
