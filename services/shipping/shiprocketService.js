const axios = require("axios");
const {
  getShiprocketToken,
  invalidateShiprocketToken,
  SR_BASE,
} = require("../../config/shiprocket");

async function srClient() {
  const token = await getShiprocketToken();
  const client = axios.create({
    baseURL: SR_BASE,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });

  // Cached token rejected (401 token_expired / invalid) → log in again and
  // retry the request once with the fresh token.
  client.interceptors.response.use(undefined, async (err) => {
    const cfg = err.config;
    if (err.response?.status !== 401 || !cfg || cfg._srRetried) throw err;
    cfg._srRetried = true;
    await invalidateShiprocketToken();
    const fresh = await getShiprocketToken();
    client.defaults.headers.Authorization = `Bearer ${fresh}`;
    cfg.headers = { ...cfg.headers, Authorization: `Bearer ${fresh}` };
    return client.request(cfg);
  });

  return client;
}

async function createShipment(order) {
  const client = await srClient();
  const sa = order.shippingAddress;

  const shipping = order.shippingAddress;
  const billing = order.billingSameAsShipping
    ? order.shippingAddress
    : order.billingAddress;

  // Log the full payload so you can see exactly what's being sent

  // A shipment cancelled in Shiprocket keeps its channel order id there, so a
  // re-push needs a fresh one.
  const cancelledCount =
    order.shipping?.gatewayResponse?.cancelledShipments?.length || 0;

  const orderItems = order.items.map((i) => ({
    name: i.name,
    sku: i.sku || String(i.product),
    units: i.quantity,
    // originalPrice is null when there's no compare-at price
    selling_price: i.originalPrice ?? i.unitPrice,
    discount: i.originalPrice ? i.originalPrice - i.unitPrice : 0,
    hsn: 711319,
  }));

  // Shiprocket derives the grand total as
  //   sub_total + shipping_charges - total_discount
  // so sub_total must be the items value only (not the final payable), or a
  // large coupon pushes the COD grand total to zero/negative and is rejected.
  const itemsValue = orderItems.reduce(
    (sum, i) => sum + (i.selling_price - i.discount) * i.units,
    0,
  );

  const payload = {
    order_id: cancelledCount
      ? `${order.orderNumber}-R${cancelledCount}`
      : order.orderNumber,
    order_date: new Date(order.placedAt).toISOString().split("T")[0],

    pickup_location: process.env.SHIPROCKET_PICKUP_LOCATION || "Primary",

    // Billing Details
    billing_customer_name: billing.fullName,
    billing_last_name: "",
    billing_address: billing.addressLine1,
    billing_address_2: billing.addressLine2 || "",
    billing_city: billing.city,
    billing_pincode: billing.pincode,
    billing_state: billing.state,
    billing_country: billing.country || "India",
    billing_email: order.customerEmail,
    billing_phone: billing.phone,

    // Shipping Details
    shipping_customer_name: shipping.fullName,
    shipping_last_name: "",
    shipping_address: shipping.addressLine1,
    shipping_address_2: shipping.addressLine2 || "",
    shipping_city: shipping.city,
    shipping_pincode: shipping.pincode,
    shipping_state: shipping.state,
    shipping_country: shipping.country || "India",
    shipping_email: order.customerEmail,
    shipping_phone: shipping.phone,

    shipping_is_billing: order.billingSameAsShipping ? 1 : 0,

    order_items: orderItems,

    payment_method: order.payment.method === "cod" ? "COD" : "Prepaid",

    // Order-level coupon discount and shipping, so the Shiprocket invoice
    // shows them instead of just the net total.
    shipping_charges: Number(order.pricing.shippingCharge || 0),
    total_discount: Number(order.pricing.discountAmount || 0),
    sub_total: itemsValue,
    length: 10,
    breadth: 10,
    height: 5,
    weight: 0.3,
  };

  // console.log("Shiprocket payload:", JSON.stringify(payload, null, 2));

  try {
    const { data } = await client.post("/orders/create/adhoc", payload);
    return data;

    console.log("response", data);
  } catch (err) {
    console.error(
      "Shiprocket createShipment error:",
      JSON.stringify(err.response?.data, null, 2),
    );
    throw new Error(
      `Shiprocket order creation failed: ${JSON.stringify(err.response?.data?.message || err.message)}`,
    );
  }
}

// Get available couriers
// Try First
async function getAvailableCouriers(shipmentId) {
  const client = await srClient();

  const { data } = await client.get(
    `/courier/serviceability/shipment/${shipmentId}`,
  );

  return data;
}
// Or use this
// const { data } = await client.get(
//   `/courier/serviceability`,
//   {
//     params: {
//       shipment_id: shipmentId,
//     },
//   }
// );

// Request a courier pickup

async function schedulePickup(shipmentIds) {
  const client = await srClient();

  try {
    const { data } = await client.post("/courier/generate/pickup", {
      shipment_id: shipmentIds,
    });

    return data;
  } catch (err) {
    console.log("Pickup Error:", JSON.stringify(err.response?.data, null, 2));
    throw err;
  }
}

// Generate AWB (Airway Bill) for a shipment
async function assignAWB(shipmentId, courierId) {
  const client = await srClient();
  const { data } = await client.post("/courier/assign/awb", {
    shipment_id: shipmentId,
    courier_id: courierId,
  });
  return data;
}

// Cancel a shipment
async function cancelShipment(orderIds) {
  const client = await srClient();
  const { data } = await client.post("/orders/cancel", { ids: orderIds });
  return data;
}

module.exports = { createShipment, schedulePickup, assignAWB, cancelShipment };
