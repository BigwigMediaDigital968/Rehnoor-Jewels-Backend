const axios = require("axios");
const Order = require("../../model/Order/orderModel");
const Product = require("../../model/products/productModel");
const { createOrder } = require("../../services/order/orderService");
const { markCodPaidOnDelivery } = require("../../services/payment/codService");
const {
  buildItemsWithCollections,
} = require("../../controller/coupon/couponController");
const { recordCouponUsage } = require("../../services/coupon/couponUsage");
const { prepaidDiscountFor } = require("../../config/prepaid");

// Keep in sync with Rehnoor-Jewels-Frontend/app/lib/checkoutTotals.ts
const FREE_SHIPPING_THRESHOLD = 1000; // free shipping from ₹1000 (after discounts)
const SHIPPING_CHARGE = 129;
// const sendAdminWhatsApp = require("../../services/mail/sendAdminWhatsApp.js");
const dispatchOrderNotifications = require("../../services/notification/dispatchOrderNotifications");

// Helper function to get Shiprocket Auth Token
const getShiprocketToken = async () => {
  try {
    const response = await axios.post(
      "https://apiv2.shiprocket.in/v1/external/auth/login",
      {
        email: process.env.SHIPROCKET_EMAIL,
        password: process.env.SHIPROCKET_PASSWORD,
      },
    );
    return response.data.token;
  } catch (err) {
    console.error("Failed to generate Shiprocket Auth Token:", err.message);
    return null;
  }
};

// ─── Status helper ────────────────────────────────────────────────────────────

function applyStatusChange(order, newStatus, note = "", changedBy = "admin") {
  order.statusHistory.push({
    status: newStatus,
    note,
    changedBy,
    changedAt: new Date(),
  });
  order.status = newStatus;

  const now = new Date();
  const timestamps = {
    confirmed: () => {
      order.confirmedAt = now;
    },
    processing: () => {
      order.processedAt = now;
    },
    shipped: () => {
      order.shippedAt = now;
      order.shipping.shippedAt = now;
    },
    delivered: () => {
      order.deliveredAt = now;
      order.shipping.deliveredAt = now;
      markCodPaidOnDelivery(order, now);
    },
    cancelled: () => {
      order.cancelledAt = now;
    },
    returned: () => {
      order.returnedAt = now;
    },
    refunded: () => {
      order.refundedAt = now;
    },
  };
  timestamps[newStatus]?.();
}

async function resolveOrderItem(raw, { adminPriceOverride = false } = {}) {
  const product = await Product.findOne({
    _id: raw.productId,
    isActive: true,
  }).select("name slug sku images price originalPrice category variants");

  if (!product) {
    throw Object.assign(
      new Error(`Product not found or inactive: ${raw.productId}`),
      { status: 400 },
    );
  }

  const quantity = Math.max(1, Number(raw.quantity) || 1);

  // ── Resolve variant ────────────────────────────────────────────────────────
  let variantSnapshot = null;
  let unitPrice =
    adminPriceOverride && raw.unitPrice != null
      ? Number(raw.unitPrice)
      : product.price;
  let originalPrice = product.originalPrice ?? null;
  let itemSku = product.sku || "";

  if (raw.variantId) {
    const variant = product.variants?.id(raw.variantId);

    if (!variant) {
      throw Object.assign(
        new Error(
          `Variant ${raw.variantId} not found on product "${product.name}"`,
        ),
        { status: 400 },
      );
    }
    if (!variant.isActive) {
      throw Object.assign(
        new Error(
          `Variant "${variant.title || raw.variantId}" is not available for "${product.name}"`,
        ),
        { status: 400 },
      );
    }

    // Variant price takes precedence over base price; admin can still override
    unitPrice =
      adminPriceOverride && raw.unitPrice != null
        ? Number(raw.unitPrice)
        : variant.price;
    originalPrice = variant.originalPrice ?? null;
    itemSku = variant.sku || product.sku || "";

    // First variant image; fall back to product gallery
    const variantImage =
      variant.images?.[0]?.src || product.images?.[0]?.src || "";

    variantSnapshot = {
      variantId: variant._id,
      title: variant.title || "",
      sku: variant.sku || "",
      options: Object.fromEntries(variant.options ?? new Map()),
      weightGrams: variant.weightGrams ?? 0,
      image: variantImage,
    };
  }

  return {
    product: product._id,
    name: product.name,
    slug: product.slug,
    sku: itemSku,
    image: product.images?.[0]?.src || "",
    category: product.category || "",
    variant: variantSnapshot,
    unitPrice,
    originalPrice,
    quantity,
    lineTotal: unitPrice * quantity,
    customNote: raw.customNote || "",
  };
}

// ─── Error normaliser ─────────────────────────────────────────────────────────

function handleOrderError(error, res) {
  if (error.status) {
    return res
      .status(error.status)
      .json({ success: false, message: error.message });
  }
  if (error.name === "ValidationError") {
    const errors = Object.values(error.errors).map((e) => e.message);
    return res.status(400).json({ success: false, message: errors[0], errors });
  }
  console.error("[orderController]", error);
  return res
    .status(500)
    .json({ success: false, message: "Internal server error." });
}

// ─── Admin list/stats filter ──────────────────────────────────────────────────
// Shared by adminGetAllOrders and adminGetOrderStats so both see the same set.

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const PERIOD_DAYS = { "7d": 7, "30d": 30, "90d": 90 };

function buildAdminOrderFilter({
  period,
  status,
  search,
  paymentStatus,
  paymentMethod,
  source,
  isPriority,
  startDate,
  endDate,
}) {
  const filter = {
    isTrashed: { $ne: true },
  };
  if (status) filter.status = status;
  if (paymentStatus) filter["payment.status"] = paymentStatus;
  if (paymentMethod) filter["payment.method"] = paymentMethod;
  if (source) filter.source = source;
  if (isPriority) filter.isPriority = isPriority === "true";
  if (startDate || endDate) {
    filter.placedAt = {};
    if (startDate) filter.placedAt.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      // A date-only value (YYYY-MM-DD) means "through the end of that day"
      if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) end.setUTCHours(23, 59, 59, 999);
      filter.placedAt.$lte = end;
    }
  }
  // Period window — keeps the later of the period start and startDate
  const days = PERIOD_DAYS[period];
  if (days) {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    filter.placedAt = filter.placedAt || {};
    if (!filter.placedAt.$gte || filter.placedAt.$gte < since) {
      filter.placedAt.$gte = since;
    }
  }
  if (search) {
    const regex = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { orderNumber: regex },
      { customerName: regex },
      { customerEmail: regex },
      { customerPhone: regex },
      { "shipping.trackingNumber": regex },
    ];
  }
  return filter;
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC ROUTES
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/orders
const placeOrder = async (req, res) => {
  try {
    const {
      customerName,
      customerEmail,
      customerPhone,
      items: rawItems,
      shippingAddress,
      billingAddress,
      billingSameAsShipping = true,
      paymentMethod = "cod",
      couponCode,
      customerNote,
      giftMessage,
      isGift = false,
      source = "website",
    } = req.body;

    if (!rawItems?.length) {
      return res.status(400).json({
        success: false,
        message: "Order must contain at least one item.",
      });
    }

    // ── Resolve items ──────────────────────────────────────────────────────
    const orderItems = await Promise.all(
      rawItems.map((raw) => resolveOrderItem(raw)),
    );

    let subtotal = orderItems.reduce((sum, i) => sum + i.lineTotal, 0);
    let totalItemCount = orderItems.reduce((sum, i) => sum + i.quantity, 0);
    // Shipping is decided after the coupon (see below): free only when the
    // order value AFTER discounts/offers is ₹1000 or more.
    let freeShippingCoupon = false;

    // ── Coupon validation ──────────────────────────────────────────────────
    let couponSnapshot = null;
    let discountAmount = 0;

    if (couponCode?.trim()) {
      const Coupon = require("../../model/coupon/couponModal");
      const couponDoc = await Coupon.findOne({
        code: couponCode.trim().toUpperCase(),
      });

      if (!couponDoc) {
        return res.status(400).json({
          success: false,
          message: "Invalid coupon code.",
          field: "couponCode",
        });
      }

      const prevOrderCount = await Order.countDocuments({
        customerEmail: customerEmail.toLowerCase(),
        status: { $nin: ["cancelled", "failed"] },
      });

      // Pass the real items: product/collection limits and Buy X Get Y
      // need them (without items every BOGO coupon was rejected here).
      const couponItems = await buildItemsWithCollections(
        orderItems.map((i) => ({
          productId: i.product,
          variantId: i.variant?.variantId || null,
          price: i.unitPrice,
          quantity: i.quantity,
        })),
      );

      const validation = couponDoc.calculateDiscount({
        subtotal,
        itemCount: totalItemCount,
        items: couponItems,
        userEmail: customerEmail,
        userId: req.user?.id || req.user?._id || null,
        isFirstOrder: prevOrderCount === 0,
      });

      if (!validation.valid) {
        return res.status(400).json({
          success: false,
          message: validation.message,
          field: "couponCode",
        });
      }

      if (couponDoc.discountType === "free_shipping") {
        freeShippingCoupon = true;
      } else {
        discountAmount = validation.discountAmount;
      }

      couponSnapshot = {
        couponId: couponDoc._id,
        code: couponDoc.code,
        discountType: couponDoc.discountType,
        discountValue: couponDoc.discountValue,
        discountAmount,
      };
    }

    // ── Shipping: charged whenever the discounted order value is below ₹1000
    // (coupon, Buy X Get Y, any offer). Only a free_shipping coupon waives it.
    const discountedValue = subtotal - discountAmount;
    const shippingCharge =
      freeShippingCoupon || discountedValue >= FREE_SHIPPING_THRESHOLD
        ? 0
        : SHIPPING_CHARGE;

    // Prepaid offer: online payments get a flat discount on top of any coupon
    const prepaidDiscount =
      paymentMethod === "razorpay"
        ? prepaidDiscountFor(subtotal + shippingCharge - discountAmount)
        : 0;

    const total = Math.max(
      0,
      subtotal + shippingCharge - discountAmount - prepaidDiscount,
    );

    const { order, razorpayOrderId } = await createOrder({
      customerName,
      customerEmail,
      customerPhone,
      items: orderItems,
      shippingAddress,
      billingAddress,
      billingSameAsShipping,
      pricing: {
        subtotal,
        shippingCharge,
        discountAmount: discountAmount + prepaidDiscount, // all discounts
        prepaidDiscount, // part of discountAmount
        taxAmount: 0,
        total,
      },
      coupon: couponSnapshot,
      payment: { method: paymentMethod },
      customerNote: customerNote || "",
      giftMessage: giftMessage || "",
      isGift,
      source,
      ipAddress: req.ip || null,
      userAgent: req.headers["user-agent"] || "",
    });

    // Coupon usage: COD counts now (order is confirmed). Prepaid counts only
    // once payment is confirmed (markOrderPaid / Razorpay webhook), so an
    // abandoned or failed payment never uses up the customer's coupon.
    if (couponSnapshot?.code && paymentMethod === "cod") {
      await recordCouponUsage(order);
    }

    // COD orders are confirmed immediately. Prepaid orders notify from
    // markOrderPaid / the Razorpay webhook once payment actually lands.
    if (paymentMethod === "cod") {
      await dispatchOrderNotifications(order, { markOn: order });
      // sendAdminWhatsApp(order).catch(console.error);
    }

    return res.status(201).json({
      success: true,
      message: "Order placed successfully.",
      data: {
        _id: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        pricing: {
          subtotal: order.pricing.subtotal,
          shippingCharge: order.pricing.shippingCharge,
          discountAmount: order.pricing.discountAmount,
          prepaidDiscount: order.pricing.prepaidDiscount || 0,
          total: order.pricing.total,
        },
        coupon: couponSnapshot
          ? {
              code: couponSnapshot.code,
              discountType: couponSnapshot.discountType,
              discountAmount: couponSnapshot.discountAmount,
            }
          : null,
        paymentMethod: order.payment.method,
        razorpayOrderId: razorpayOrderId || null,
      },
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// GET /api/orders/track/:orderNumber
const trackOrder = async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const { email } = req.query;

    const query = { orderNumber: orderNumber.trim() };
    if (email) {
      query.customerEmail = email.toLowerCase().trim();
    }

    const order = await Order.findOne(query);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found. Please verify the order number.",
      });
    }

    // Dynamic Live Sync: If an AWB (tracking number) is assigned, fetch live Shiprocket data
    const awb = order.shipping?.trackingNumber || order.shipping?.awbCode;
    if (awb) {
      try {
        const token = await getShiprocketToken();
        if (token) {
          const trackRes = await axios.get(
            `https://apiv2.shiprocket.in/v1/external/courier/track/awb/${awb}`,
            { headers: { Authorization: `Bearer ${token}` } },
          );

          const trackingInfo = trackRes.data?.tracking_data;

          if (trackingInfo && trackingInfo.track_status === 1) {
            const latestData = trackingInfo.shipment_track[0];
            const scans = trackingInfo.shipment_track_activities || [];

            // 1. Dynamic Status Mapping
            let liveStatus = order.status;
            const currentSrStatus =
              latestData.current_status?.toLowerCase() || "";

            if (currentSrStatus.includes("delivered")) {
              liveStatus = "delivered";
            } else if (
              currentSrStatus.includes("pickup") ||
              currentSrStatus.includes("transit") ||
              currentSrStatus.includes("out for delivery")
            ) {
              liveStatus = "shipped";
            } else if (currentSrStatus.includes("cancelled")) {
              liveStatus = "cancelled";
            }

            // 2. Format History Milestones into unified UI timelines
            const updatedHistory = scans.map((act) => ({
              status: act.activity || act.status,
              location: act.location || "In Transit",
              timestamp: new Date(act.date),
              comment: act.activity || "Courier transit update.",
            }));

            // 3. Persist latest metrics to local DB
            order.status = liveStatus;
            order.statusHistory = updatedHistory;
            if (liveStatus === "shipped" && !order.shippedAt)
              order.shippedAt = new Date();
            if (liveStatus === "delivered") {
              if (!order.deliveredAt) order.deliveredAt = new Date();
              markCodPaidOnDelivery(order, order.deliveredAt);
            }
            if (latestData.courier_name)
              order.courierName = latestData.courier_name;
            if (latestData.edd)
              order.expectedDeliveryDate = new Date(latestData.edd);

            await order.save();
          }
        }
      } catch (syncError) {
        // Log error silently and fallback safely to displaying last saved DB records
        console.error(
          "[LIVE SYNC FAILED] Fallback to standard DB records:",
          syncError.message,
        );
      }
    }

    // Construct final clean payload for your tracking dashboard page
    const trackingResponse = {
      orderNumber: order.orderNumber,
      status: order.status,
      statusHistory: order.statusHistory || [],
      dates: {
        placedAt: order.placedAt,
        shippedAt: order.shippedAt,
        deliveredAt: order.deliveredAt,
        expectedDeliveryDate: order.expectedDeliveryDate || null,
      },
      customer: {
        name: order.customerName,
        phone: order.customerPhone,
      },
      shipping: {
        address: order.shippingAddress,
        courier: order.courierName || "Processing Package",
        trackingNumber: order.shipping?.trackingNumber || null,
        trackingUrl: order.shipping?.trackingUrl || null,
      },
      pricing: {
        total: order.pricing.total,
      },
      items: order.items.map((item) => ({
        title: item.title,
        quantity: item.quantity,
        image: item.image || null,
      })),
    };

    return res.status(200).json({
      success: true,
      data: trackingResponse,
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// GET /api/orders/my
const getMyOrders = async (req, res) => {
  try {
    const { page = 1, limit = 10 } = req.query;
    const skip = (Number(page) - 1) * Number(limit);
    const filter = { customerEmail: req.user.email };

    const [orders, total] = await Promise.all([
      Order.find(filter)
        .select(
          "orderNumber status pricing.total items placedAt shipping.trackingNumber",
        )
        .sort("-placedAt")
        .skip(skip)
        .limit(Number(limit)),
      Order.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: orders,
      pagination: {
        total,
        page: +page,
        limit: +limit,
        totalPages: Math.ceil(total / +limit),
      },
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// POST /api/orders/:id/cancel
const customerCancelOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });

    if (!["pending", "confirmed"].includes(order.status)) {
      return res.status(400).json({
        success: false,
        message: "Order cannot be cancelled at this stage.",
      });
    }

    const { reason = "" } = req.body;
    applyStatusChange(
      order,
      "cancelled",
      `Customer cancelled: ${reason}`,
      "customer",
    );
    order.cancellationReason = reason;
    await order.save();

    return res.status(200).json({
      success: true,
      message: "Order cancelled successfully.",
      data: { orderNumber: order.orderNumber, status: order.status },
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN ROUTES
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/admin/orders
const adminGetAllOrders = async (req, res) => {
  try {
    const { page = 1, limit = 20, sort = "-placedAt" } = req.query;

    const filter = buildAdminOrderFilter(req.query);

    const skip = (Number(page) - 1) * Number(limit);
    const [orders, total] = await Promise.all([
      Order.find(filter)
        .select("-statusHistory -userAgent")
        .sort(sort)
        .skip(skip)
        .limit(Number(limit)),
      Order.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: orders,
      pagination: {
        total,
        page: +page,
        limit: +limit,
        totalPages: Math.ceil(total / +limit),
      },
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// GET /api/admin/orders/stats
const adminGetOrderStats = async (req, res) => {
  try {
    const { period = "all", status } = req.query;

    // 1. Same filter as the order list (including the period window)
    const baseMatch = buildAdminOrderFilter(req.query);

    // Valid statuses for revenue calculation
    const validRevenueStatuses = [
      "confirmed",
      "processing",
      "ready_to_ship",
      "shipped",
      "out_for_delivery",
      "delivered",
    ];

    const revenueMatch = { ...baseMatch };
    if (!status) {
      revenueMatch.status = { $in: validRevenueStatuses };
    }


    // 3. Execute queries concurrently
    // Net revenue: money actually collected (paid / partially refunded), minus refunds
    // (intersect with an active paymentStatus filter instead of overriding it)
    const NET_PAYMENT_STATUSES = ["paid", "partially_refunded"];
    const netMatch = {
      ...revenueMatch,
      "payment.status": req.query.paymentStatus
        ? NET_PAYMENT_STATUSES.includes(req.query.paymentStatus)
          ? req.query.paymentStatus
          : { $in: [] }
        : { $in: NET_PAYMENT_STATUSES },
    };

    const [statusBreakdown, revenueStats, periodStats, netStats, allOrdersStats] =
      await Promise.all([
      // Status breakdown honoring overall active filters
      Order.aggregate([
        { $match: baseMatch },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),

      // Total overall revenue within active filters
      Order.aggregate([
        { $match: revenueMatch },
        {
          $group: {
            _id: null,
            totalRevenue: { $sum: "$pricing.total" },
            totalOrders: { $sum: 1 },
          },
        },
      ]),

      // Stats restricted to selected period & active filters
      Order.aggregate([
        { $match: revenueMatch },
        {
          $group: {
            _id: null,
            orders: { $sum: 1 },
            revenue: { $sum: "$pricing.total" },
            avgOrderValue: { $avg: "$pricing.total" },
          },
        },
      ]),

      Order.aggregate([
        { $match: netMatch },
        {
          $group: {
            _id: null,
            net: {
              $sum: {
                $subtract: [
                  "$pricing.total",
                  { $ifNull: ["$payment.refundAmount", 0] },
                ],
              },
            },
            paidOrders: { $sum: 1 },
          },
        },
      ]),

      // All-orders gross ("incoming business"): honours every active filter
      // (period, dates, search, status, payment, source…) but does NOT restrict
      // to valid statuses, so failed / cancelled / returned / refunded orders
      // are counted at their full amount (no refund deduction)
      Order.aggregate([
        { $match: baseMatch },
        {
          $group: {
            _id: null,
            total: { $sum: "$pricing.total" },
            orders: { $sum: 1 },
          },
        },
      ]),
    ]);

    // Format status breakdown map
    const byStatus = {};
    statusBreakdown.forEach(({ _id, count }) => {
      if (_id) byStatus[_id] = count;
    });

    const totalOrders = Object.values(byStatus).reduce((a, b) => a + b, 0);

    return res.status(200).json({
      success: true,
      data: {
        totalOrders,
        byStatus,
        revenue: {
          total: revenueStats[0]?.totalRevenue || 0,
          paidOrders: revenueStats[0]?.totalOrders || 0,
        },
        grossRevenue: {
          total: revenueStats[0]?.totalRevenue || 0,
          paidOrders: revenueStats[0]?.totalOrders || 0,
        },
        // Incoming business: all statuses within active filters, no refund deduction
        allOrdersGrossRevenue: {
          total: allOrdersStats[0]?.total || 0,
          orders: allOrdersStats[0]?.orders || 0,
        },
        netRevenue: {
          total: netStats[0]?.net || 0,
          paidOrders: netStats[0]?.paidOrders || 0,
        },
        period: {
          label: period,
          orders: periodStats[0]?.orders || 0,
          revenue: periodStats[0]?.revenue || 0,
          netRevenue: netStats[0]?.net || 0,
          avgOrderValue: Math.round(periodStats[0]?.avgOrderValue || 0),
        },
      },
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// GET /api/admin/orders/:id
const adminGetOrderById = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id).populate(
      "items.product",
      "name slug images price isActive variants",
    );

    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });
    return res.status(200).json({ success: true, data: order });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// PATCH /api/admin/orders/:id/status
const adminUpdateOrderStatus = async (req, res) => {
  try {
    const { status, note = "", changedBy = "admin" } = req.body;

    const VALID = [
      "pending",
      "confirmed",
      "processing",
      "ready_to_ship",
      "shipped",
      "out_for_delivery",
      "delivered",
      "cancelled",
      "return_requested",
      "return_in_transit",
      "returned",
      "refunded",
      "failed",
    ];
    if (!status || !VALID.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Valid: ${VALID.join(", ")}`,
      });
    }

    const order = await Order.findById(req.params.id);
    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });

    applyStatusChange(order, status, note, changedBy);
    await order.save();

    return res.status(200).json({
      success: true,
      message: `Order status updated to "${status}".`,
      data: {
        _id: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        statusHistory: order.statusHistory,
      },
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// PATCH /api/admin/orders/:id/payment
const adminUpdatePayment = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });

    const {
      status,
      gatewayOrderId,
      gatewayPaymentId,
      gatewaySignature,
      gatewayResponse,
      amountPaid,
      paidAt,
      refundId,
      refundAmount,
      refundReason,
      refundedAt,
    } = req.body;

    if (status) order.payment.status = status;
    if (gatewayOrderId) order.payment.gatewayOrderId = gatewayOrderId;
    if (gatewayPaymentId) order.payment.gatewayPaymentId = gatewayPaymentId;
    if (gatewaySignature) order.payment.gatewaySignature = gatewaySignature;
    if (gatewayResponse) order.payment.gatewayResponse = gatewayResponse;
    if (amountPaid != null) order.payment.amountPaid = amountPaid;
    if (paidAt) order.payment.paidAt = new Date(paidAt);
    if (refundId) order.payment.refundId = refundId;
    if (refundAmount != null) order.payment.refundAmount = refundAmount;
    if (refundReason) order.payment.refundReason = refundReason;
    if (refundedAt) order.payment.refundedAt = new Date(refundedAt);

    if (status === "paid" && order.status === "pending") {
      applyStatusChange(order, "confirmed", "Payment confirmed", "system");
    }

    await order.save();
    return res.status(200).json({
      success: true,
      message: "Payment updated.",
      data: order.payment,
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// PATCH /api/admin/orders/:id/shipping
const adminUpdateShipping = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });

    const {
      carrier,
      carrierId,
      trackingNumber,
      trackingUrl,
      awbCode,
      waybill,
      courierName,
      estimatedDeliveryDate,
      gatewayResponse,
      shippedAt,
      method,
    } = req.body;

    if (carrier) order.shipping.carrier = carrier;
    if (carrierId) order.shipping.carrierId = carrierId;
    if (trackingNumber) order.shipping.trackingNumber = trackingNumber;
    if (trackingUrl) order.shipping.trackingUrl = trackingUrl;
    if (awbCode) order.shipping.awbCode = awbCode;
    if (waybill) order.shipping.waybill = waybill;
    if (courierName) order.shipping.courierName = courierName;
    if (estimatedDeliveryDate)
      order.shipping.estimatedDeliveryDate = new Date(estimatedDeliveryDate);
    if (gatewayResponse) order.shipping.gatewayResponse = gatewayResponse;
    if (method) order.shipping.method = method;
    if (shippedAt) order.shipping.shippedAt = new Date(shippedAt);

    if (
      trackingNumber &&
      !["shipped", "out_for_delivery", "delivered"].includes(order.status)
    ) {
      applyStatusChange(
        order,
        "shipped",
        `Shipped via ${carrier || "carrier"} — AWB: ${awbCode || trackingNumber}`,
        "admin",
      );
    }

    await order.save();
    return res.status(200).json({
      success: true,
      message: "Shipping updated.",
      data: order.shipping,
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// PUT /api/admin/orders/:id
const adminUpdateOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });

    const {
      shippingAddress,
      billingAddress,
      adminNote,
      internalTags,
      isPriority,
      customerNote,
      giftMessage,
      isGift,
      cancellationReason,
      returnReason,
    } = req.body;

    if (shippingAddress) order.shippingAddress = shippingAddress;
    if (billingAddress) order.billingAddress = billingAddress;
    if (adminNote != null) order.adminNote = adminNote;
    if (internalTags) order.internalTags = internalTags;
    if (isPriority != null) order.isPriority = isPriority;
    if (customerNote) order.customerNote = customerNote;
    if (giftMessage) order.giftMessage = giftMessage;
    if (isGift != null) order.isGift = isGift;
    if (cancellationReason) order.cancellationReason = cancellationReason;
    if (returnReason) order.returnReason = returnReason;

    await order.save();
    return res
      .status(200)
      .json({ success: true, message: "Order updated.", data: order });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// DELETE /api/admin/orders/:id
const adminDeleteOrder = async (req, res) => {
  try {
    const order = await Order.findByIdAndDelete(req.params.id);
    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });
    return res.status(200).json({ success: true, message: "Order deleted." });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// POST /api/admin/orders — manual order creation from admin panel
const adminCreateOrder = async (req, res) => {
  try {
    const { items: rawItems, ...rest } = req.body;

    if (!rawItems?.length) {
      return res.status(400).json({
        success: false,
        message: "Order must contain at least one item.",
      });
    }

    // Admin can pass raw.unitPrice to override the product/variant price
    const orderItems = await Promise.all(
      rawItems.map((raw) =>
        resolveOrderItem(raw, { adminPriceOverride: true }),
      ),
    );

    const subtotal = orderItems.reduce((sum, i) => sum + i.lineTotal, 0);
    const shippingCharge =
      rest.pricing?.shippingCharge ?? (subtotal >= 2000 ? 0 : 149);
    const discountAmount = rest.pricing?.discountAmount ?? 0;
    const total = subtotal + shippingCharge - discountAmount;

    const order = await Order.create({
      ...rest,
      items: orderItems,
      pricing: {
        subtotal,
        shippingCharge,
        discountAmount,
        taxAmount: 0,
        total,
      },
      payment: rest.payment || { method: "cod", status: "pending" },
      shipping: rest.shipping || {
        charge: shippingCharge,
        isFree: shippingCharge === 0,
      },
      source: rest.source || "admin",
      statusHistory: [
        {
          status: rest.status || "pending",
          note: "Order created by admin",
          changedBy: "admin",
          changedAt: new Date(),
        },
      ],
    });

    return res
      .status(201)
      .json({ success: true, message: "Order created.", data: order });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// 1. SOFT DELETE (Move to Trash)
// Instead of findByIdAndDelete, update isTrashed and set trashedAt
const adminTrashOrder = async (req, res) => {
  try {
    const order = await Order.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          isTrashed: true,
          trashedAt: new Date(),
        },
      },
      { new: true },
    );

    if (!order) {
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });
    }

    return res.status(200).json({
      success: true,
      message:
        "Order moved to trash. It will be permanently deleted after 30 days.",
      data: order,
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// 2. RESTORE ORDER (Recover from Trash)
const adminRestoreOrder = async (req, res) => {
  try {
    const order = await Order.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          isTrashed: false,
          trashedAt: null, // Removing trashedAt stops the TTL countdown
        },
      },
      { new: true },
    );

    if (!order) {
      return res
        .status(404)
        .json({ success: false, message: "Order not found." });
    }

    return res.status(200).json({
      success: true,
      message: "Order restored successfully.",
      data: order,
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// 3. PERMANENT DELETE (Hard Delete from Trash)
const adminPermanentDeleteOrder = async (req, res) => {
  try {
    const order = await Order.findOneAndDelete({
      _id: req.params.id,
      isTrashed: true, // Safety check: only allow hard deleting orders that are in trash
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found in trash.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Order permanently deleted.",
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// 4. GET TRASHED ORDERS LIST
const adminGetTrashedOrders = async (req, res) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 20;

    const query = { isTrashed: true };

    const total = await Order.countDocuments(query);
    const orders = await Order.find(query)
      .sort({ trashedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    return res.status(200).json({
      success: true,
      data: orders,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return handleOrderError(error, res);
  }
};

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  placeOrder,
  trackOrder,
  getMyOrders,
  customerCancelOrder,
  adminGetAllOrders,
  adminGetOrderStats,
  adminGetOrderById,
  adminUpdateOrderStatus,
  adminUpdatePayment,
  adminUpdateShipping,
  adminUpdateOrder,
  adminDeleteOrder,
  adminCreateOrder,
  adminTrashOrder,
  adminRestoreOrder,
  adminPermanentDeleteOrder,
  adminGetTrashedOrders,
};
