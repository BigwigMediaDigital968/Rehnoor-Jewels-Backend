const Coupon = require("../../model/coupon/couponModal");
const Order = require("../../model/Order/orderModel");
const Product = require("../../model/products/productModel");
const Collection = require("../../model/collection/collectionModel");
// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const sendError = (res, status, message, details = null) =>
  res
    .status(status)
    .json({ success: false, message, ...(details && { details }) });

const sendSuccess = (res, data, message = "Success", status = 200) =>
  res.status(status).json({ success: true, message, ...data });

// ─────────────────────────────────────────────────────────────────────────────
// ── ADMIN CONTROLLERS ────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────

// ── [POST] /api/admin/coupons ─────────────────────────────────────────────────
// Create a new coupon
exports.createCoupon = asyncHandler(async (req, res) => {
  const {
    code,
    name,
    description,
    discountType,
    discountValue,
    maxDiscountAmount,
    minOrderAmount,
    minItemCount,
    usageLimitTotal,
    usageLimitPerUser,
    startsAt,
    expiresAt,
    isActive,
    restrictions,
    isStackable,
    buyXGetY,
    tags,
    internalNote,
    isAutoApply,
    priority,
    isPaused,
    showInCart,
  } = req.body;

  // Validation
  if (!code || !name || !discountType)
    return sendError(res, 400, "code, name, and discountType are required.");

  if (
    ["flat", "percent"].includes(discountType) &&
    (!discountValue || discountValue <= 0)
  )
    return sendError(
      res,
      400,
      "discountValue must be > 0 for flat/percent coupons.",
    );

  if (discountType === "percent" && discountValue > 100)
    return sendError(res, 400, "Percent discount cannot exceed 100%.");

  if (expiresAt && startsAt && new Date(expiresAt) <= new Date(startsAt))
    return sendError(res, 400, "expiresAt must be after startsAt.");

  const existing = await Coupon.findOne({ code: code.toUpperCase().trim() });
  if (existing)
    return sendError(res, 409, `Coupon code "${code}" already exists.`);

  const coupon = await Coupon.create({
    code: code.toUpperCase().trim(),
    name,
    description,
    discountType,
    discountValue,
    maxDiscountAmount: maxDiscountAmount || null,
    minOrderAmount: minOrderAmount || 0,
    minItemCount: minItemCount || 0,
    usageLimitTotal: usageLimitTotal ?? null,
    usageLimitPerUser: usageLimitPerUser ?? 1,
    startsAt: startsAt ? new Date(startsAt) : new Date(),
    expiresAt: expiresAt ? new Date(expiresAt) : null,
    isActive: isActive !== undefined ? isActive : true,
    isPaused: !!isPaused,
    isAutoApply: !!isAutoApply,
    priority: Number(priority) || 0,
    showInCart: showInCart !== false,
    restrictions: restrictions || {},
    isStackable: isStackable || false,
    buyXGetY: buyXGetY || {},
    tags: tags || [],
    internalNote: internalNote || "",
    createdBy: req.user?.id || req.user?._id || null,
    applicableProducts: req.body.applicableProducts || [],
    applicableCollections: req.body.applicableCollections || [],
  });

  return sendSuccess(res, { coupon }, "Coupon created successfully.", 201);
});

// ── [GET] /api/admin/coupons ──────────────────────────────────────────────────
// List all coupons with filters, search, pagination
exports.getAllCoupons = asyncHandler(async (req, res) => {
  const {
    page = 1,
    limit = 20,
    search = "",
    status, // "active" | "inactive" | "expired" | "paused"
    discountType,
    tag,
    sortBy = "createdAt",
    sortOrder = "desc",
  } = req.query;

  const filter = {};
  const and = []; // search and status both need $or, so combine via $and

  if (search) {
    const escaped = String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = { $regex: escaped, $options: "i" };
    and.push({ $or: [{ code: rx }, { name: rx }, { tags: rx }] });
  }

  if (discountType) filter.discountType = discountType;
  if (tag) filter.tags = tag;

  if (status === "active") {
    filter.isActive = true;
    filter.isPaused = false;
    and.push({ $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] });
  } else if (status === "inactive") {
    filter.isActive = false;
  } else if (status === "paused") {
    filter.isPaused = true;
  } else if (status === "expired") {
    filter.expiresAt = { $lte: new Date() };
  }

  if (and.length) filter.$and = and;

  const skip = (Number(page) - 1) * Number(limit);
  const sort = { [sortBy]: sortOrder === "asc" ? 1 : -1 };

  const [coupons, total] = await Promise.all([
    Coupon.find(filter)
      .select("-usageLogs") // exclude heavy usage log from list view
      .sort(sort)
      .skip(skip)
      .limit(Number(limit))
      .lean({ virtuals: true }),
    Coupon.countDocuments(filter),
  ]);

  return sendSuccess(res, {
    coupons,
    pagination: {
      total,
      page: Number(page),
      limit: Number(limit),
      pages: Math.ceil(total / Number(limit)),
    },
  });
});

// ── [GET] /api/admin/coupons/:id ──────────────────────────────────────────────
// Get single coupon with full usage log
exports.getCouponById = asyncHandler(async (req, res) => {
  const coupon = await Coupon.findById(req.params.id)
    .populate("restrictions.users", "name email")
    .populate("restrictions.products", "name slug images")
    .populate("createdBy", "name email")
    .lean({ virtuals: true });

  if (!coupon) return sendError(res, 404, "Coupon not found.");

  // Attach recent 50 usage logs
  const usageLogs = (coupon.usageLogs || [])
    .sort((a, b) => new Date(b.usedAt) - new Date(a.usedAt))
    .slice(0, 50);

  return sendSuccess(res, { coupon: { ...coupon, usageLogs } });
});

// ── [PUT] /api/admin/coupons/:id ──────────────────────────────────────────────
// Full update of a coupon
exports.updateCoupon = asyncHandler(async (req, res) => {
  const coupon = await Coupon.findById(req.params.id);
  if (!coupon) return sendError(res, 404, "Coupon not found.");

  const immutableFields = ["code", "usageCount", "usageLogs", "createdBy"];
  immutableFields.forEach((f) => delete req.body[f]);

  // Uppercase code if somehow passed
  if (req.body.code) req.body.code = req.body.code.toUpperCase().trim();

  // Date validation
  const newStart = req.body.startsAt
    ? new Date(req.body.startsAt)
    : coupon.startsAt;
  const newEnd = req.body.expiresAt
    ? new Date(req.body.expiresAt)
    : coupon.expiresAt;
  if (newEnd && newStart && newEnd <= newStart)
    return sendError(res, 400, "expiresAt must be after startsAt.");

  Object.assign(coupon, req.body);
  await coupon.save();

  return sendSuccess(res, { coupon }, "Coupon updated successfully.");
});

// ── [PATCH] /api/admin/coupons/:id/toggle ─────────────────────────────────────
// Toggle isActive on/off
exports.toggleCouponStatus = asyncHandler(async (req, res) => {
  const coupon = await Coupon.findById(req.params.id);
  if (!coupon) return sendError(res, 404, "Coupon not found.");

  coupon.isActive = !coupon.isActive;
  await coupon.save();

  return sendSuccess(
    res,
    { coupon },
    `Coupon ${coupon.isActive ? "activated" : "deactivated"}.`,
  );
});

// ── [PATCH] /api/admin/coupons/:id/pause ──────────────────────────────────────
// Pause / resume without changing dates
exports.pauseCoupon = asyncHandler(async (req, res) => {
  const coupon = await Coupon.findById(req.params.id);
  if (!coupon) return sendError(res, 404, "Coupon not found.");

  coupon.isPaused = !coupon.isPaused;
  await coupon.save();

  return sendSuccess(
    res,
    { coupon },
    `Coupon ${coupon.isPaused ? "paused" : "resumed"}.`,
  );
});

// ── [DELETE] /api/admin/coupons/:id ───────────────────────────────────────────
// Permanent delete. Past orders are unaffected: each order stores its own
// copy of the coupon (code, type, discount) in order.coupon. Only this
// coupon's usage log / analytics go with it. (To keep those, deactivate instead.)
exports.deleteCoupon = asyncHandler(async (req, res) => {
  const coupon = await Coupon.findById(req.params.id);
  if (!coupon) return sendError(res, 404, "Coupon not found.");

  const code = coupon.code;
  await coupon.deleteOne();
  return sendSuccess(res, { code }, `Coupon ${code} deleted.`);
});

// ── [GET] /api/admin/coupons/:id/analytics ────────────────────────────────────
// Revenue & usage analytics for a specific coupon
exports.getCouponAnalytics = asyncHandler(async (req, res) => {
  const coupon = await Coupon.findById(req.params.id);
  if (!coupon) return sendError(res, 404, "Coupon not found.");

  const logs = coupon.usageLogs || [];
  const totalDiscount = logs.reduce((s, l) => s + (l.discountAmount || 0), 0);
  const totalOrderValue = logs.reduce((s, l) => s + (l.orderTotal || 0), 0);

  // Usage by day (last 30 days)
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const recentLogs = logs.filter((l) => new Date(l.usedAt) >= thirtyDaysAgo);

  const byDay = {};
  recentLogs.forEach((l) => {
    const day = new Date(l.usedAt).toISOString().split("T")[0];
    byDay[day] = (byDay[day] || 0) + 1;
  });

  return sendSuccess(res, {
    analytics: {
      totalRedemptions: coupon.usageCount,
      totalDiscountGiven: Math.round(totalDiscount),
      totalOrderValue: Math.round(totalOrderValue),
      avgDiscountPerOrder: logs.length
        ? Math.round(totalDiscount / logs.length)
        : 0,
      remainingRedemptions:
        coupon.usageLimitTotal !== null
          ? Math.max(0, coupon.usageLimitTotal - coupon.usageCount)
          : null,
      usageByDay: byDay,
    },
  });
});

// ── [POST] /api/admin/coupons/bulk-generate ────────────────────────────────────
// Generate N unique single-use codes (e.g. for influencer drops)
exports.bulkGenerateCoupons = asyncHandler(async (req, res) => {
  const {
    prefix = "RJ",
    count = 10,
    discountType,
    discountValue,
    minOrderAmount = 0,
    expiresAt,
    usageLimitPerUser = 1,
    tags = [],
    name,
  } = req.body;

  if (!discountType || !discountValue)
    return sendError(res, 400, "discountType and discountValue are required.");
  if (count > 500)
    return sendError(
      res,
      400,
      "Cannot generate more than 500 coupons at once.",
    );

  const generated = [];
  const errors = [];

  const randomCode = () =>
    `${prefix.toUpperCase()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;

  for (let i = 0; i < count; i++) {
    // Retry a few times if the random code already exists
    let code = randomCode();
    for (let t = 0; t < 5 && (await Coupon.exists({ code })); t++) code = randomCode();
    try {
      const coupon = await Coupon.create({
        code,
        name: name || `${prefix} Bulk Code`,
        discountType,
        discountValue,
        minOrderAmount,
        usageLimitTotal: 1, // single-use by design
        usageLimitPerUser,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        tags,
        showInCart: false, // private single-use codes are never advertised
        createdBy: req.user?.id || req.user?._id || null,
      });
      generated.push(coupon.code);
    } catch (err) {
      errors.push({ attempt: code, error: err.message });
    }
  }

  return sendSuccess(
    res,
    { generated, errors, generatedCount: generated.length },
    `${generated.length} coupons generated.`,
    201,
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// ── PUBLIC / CHECKOUT CONTROLLERS ────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────




async function buildItemsWithCollections(cartItems) {
  const productIds = cartItems.map((i) => i.productId);

  const products = await Product.find(
    { _id: { $in: productIds } },
    { collection: 1 },
  )
    .populate("collection", "_id")
    .lean();

  const collectionsByProductId = new Map(
    products.map((p) => {
      const raw = p.collection;
      const ids = Array.isArray(raw)
        ? raw.map((c) => c._id?.toString()).filter(Boolean)
        : raw?._id
          ? [raw._id.toString()]
          : [];
      return [p._id.toString(), ids];
    }),
  );

  return cartItems.map((item) => ({
    ...item,
    collectionIds: collectionsByProductId.get(item.productId.toString()) || [],
  }));
}

exports.buildItemsWithCollections = buildItemsWithCollections;

// ── [GET] /api/coupons/available ─────────────────────────────────────────────
// Offers to show customers in the cart drawer: live coupons the admin marked
// "Show in cart drawer". Only display fields are returned — eligibility for a
// specific cart is still decided by /validate when the customer applies one.
exports.getAvailableOffers = asyncHandler(async (req, res) => {
  const now = new Date();
  const coupons = await Coupon.find({
    showInCart: { $ne: false }, // older coupons without the field are listed
    isActive: true,
    // coupons meant for specific people are never advertised
    "restrictions.emails.0": { $exists: false },
    "restrictions.users.0": { $exists: false },
    isPaused: false,
    startsAt: { $lte: now },
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  })
    .select(
      "code name description discountType discountValue maxDiscountAmount minOrderAmount minItemCount buyXGetY isAutoApply priority expiresAt usageLimitTotal usageCount restrictions.newCustomersOnly restrictions.existingCustomersOnly applicableProducts applicableCollections",
    )
    .sort({ priority: -1, createdAt: -1 })
    .lean();

  // ?productId=… → only offers this product qualifies for (product pages)
  let productCollections = null;
  const productId = req.query.productId ? String(req.query.productId) : null;
  if (productId && /^[a-f\d]{24}$/i.test(productId)) {
    const [withCols] = await buildItemsWithCollections([{ productId }]);
    productCollections = withCols?.collectionIds || [];
  }
  const appliesToProduct = (c) => {
    if (!productId) return true;
    const prods = (c.applicableProducts || []).map(String);
    const cols = (c.applicableCollections || []).map(String);
    if (!prods.length && !cols.length) return true; // storewide
    // eligible if the product is listed OR it's in a listed collection
    return (
      prods.includes(productId) ||
      (productCollections || []).some((id) => cols.includes(String(id)))
    );
  };

  const offers = coupons
    .filter((c) => c.usageLimitTotal == null || c.usageCount < c.usageLimitTotal)
    .filter(appliesToProduct)
    .map((c) => ({
      code: c.code,
      title: c.name,
      description: c.description || "",
      discountType: c.discountType,
      discountValue: c.discountValue || 0,
      maxDiscountAmount: c.maxDiscountAmount ?? null,
      minOrderAmount: c.minOrderAmount || 0,
      minItemCount: c.minItemCount || 0,
      buyQuantity: c.buyXGetY?.buyQuantity || 0,
      getQuantity: c.buyXGetY?.getQuantity || 0,
      getDiscountPercent: c.buyXGetY?.getDiscountPercent || 100,
      isAutoApply: !!c.isAutoApply,
      expiresAt: c.expiresAt || null,
      newCustomersOnly: !!c.restrictions?.newCustomersOnly,
      existingCustomersOnly: !!c.restrictions?.existingCustomersOnly,
      limitedToSelection:
        (c.applicableProducts?.length || 0) + (c.applicableCollections?.length || 0) > 0,
    }));

  res.set("Cache-Control", "public, max-age=60");
  // prepaidDiscount: ₹ off for paying online (0 = off) — drives storefront banners
  return sendSuccess(res, {
    offers,
    prepaidDiscount: require("../../config/prepaid").getPrepaidDiscount(),
  });
});

// ── [POST] /api/coupons/validate ─────────────────────────────────────────────
// Validate a coupon code at checkout — does NOT increment usage count
exports.validateCoupon = asyncHandler(async (req, res) => {
  try {
    // 1. Destructure 'items' alongside your existing properties
    const { code, subtotal, items, email, userId } = req.body;
    // console.log("here")

    if (!code || !subtotal)
      return sendError(res, 400, "code and subtotal are required.");

    const coupon = await Coupon.findOne({ code: code.toUpperCase().trim() });
    // console.log(coupon);
    if (!coupon) return sendError(res, 404, "Invalid coupon code.");

    // Check if first order for this email
    let isFirstOrder = false;
    if (email) {
      const prevOrders = await Order.countDocuments({
        customerEmail: email.toLowerCase(),
        status: { $nin: ["cancelled", "failed"] },
      });
      isFirstOrder = prevOrders === 0;
    }

    // 2. Normalize items array and calculate absolute total items in cart
    const cartItems = Array.isArray(items) ? items : [];
    // Storefront cart items carry `qty`; other callers may send `quantity`
    const totalItemCount = cartItems.reduce(
      (acc, item) => acc + (Number(item.quantity ?? item.qty) || 1),
      0,
    );

    // 3. Invoke calculation instance with the structured data array
    const itemsWithCollections = await buildItemsWithCollections(cartItems);

    const result = coupon.calculateDiscount({
      subtotal: Number(subtotal),
      itemCount: totalItemCount,
      items: itemsWithCollections, // <-- Added this to match model updates
      userEmail: email || null,
      userId: userId || null,
      isFirstOrder,
    });

    if (!result.valid) return sendError(res, 400, result.message);

    return sendSuccess(res, {
      coupon: {
        code: coupon.code,
        name: coupon.name,
        description: coupon.description,
        discountType: coupon.discountType,
        discountValue: coupon.discountValue,
        maxDiscountAmount: coupon.maxDiscountAmount,
      },
      discountAmount: result.discountAmount,
      freeItems: result.freeItems || [],
      message: result.message,
    });
  } catch (error) {
    console.log(error)
    return sendError(res, 400, "Invalid coupon code.");
  }
});


exports.getBestAutoApplyCoupon = asyncHandler( async (req, res) => {
  try {
    const {
      items = [],
      subtotal = 0,
      itemCount = 0,
      userEmail = null,
      userId = null,
      isFirstOrder = false,
    } = req.body;
 
    const now = new Date();
 
    // Narrow candidates at the DB level first — cheap fields only.
    // calculateDiscount() re-checks everything else (usage limits, per-user
    // restrictions, min order amount, etc.) since those need instance methods.
    const candidates = await Coupon.find({
      isAutoApply: true,
      isActive: true,
      isPaused: false,
      startsAt: { $lte: now },
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    }).sort({ priority: -1 });

 
    if (candidates.length === 0) {
      return res.json({ applied: false });
    }
 
    // Enrich items with collectionIds once — shared across all candidate checks.
    const itemsWithCollections = await buildItemsWithCollections(items);
 
    let best = null; // { coupon, result }
 
    for (const coupon of candidates) {
      const result = coupon.calculateDiscount({
        subtotal,
        itemCount,
        items: itemsWithCollections,
        userEmail,
        userId,
        isFirstOrder,
      });
 
      if (!result.valid) continue;
 
      if (!best) {
        best = { coupon, result };
        continue;
      }
 
      // Priority wins first (admin-declared preference), since ₹ amounts
      // aren't directly comparable across discount types (e.g. free_shipping
      // always computes discountAmount: 0 but may be worth more to the
      // customer than a small flat discount).
      if (coupon.priority > best.coupon.priority) {
        best = { coupon, result };
      } else if (
        coupon.priority === best.coupon.priority &&
        result.discountAmount > best.result.discountAmount
      ) {
        best = { coupon, result };
      }
    }
 
    if (!best) {
      return res.json({ applied: false });
    }
 
    return res.json({
      applied: true,
      code: best.coupon.code,
      discountAmount: best.result.discountAmount,
      discountType: best.result.discountType,
      discountValue: best.coupon.discountValue,
      freeItems: best.result.freeItems || [],
      message: best.result.message,
    });
  } catch (err) {
    console.error("Auto-apply coupon error:", err);
    return res.status(500).json({ applied: false, error: "Failed to evaluate auto-apply coupons." });
  }
});


// Coupon usage (usageCount + usage log) is recorded by
// services/coupon/couponUsage.js → recordCouponUsage(order), called when a COD
// order is placed or a prepaid order's payment is confirmed.
