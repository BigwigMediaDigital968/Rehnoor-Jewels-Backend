const router = require("express").Router();
const {
  verifyPayment,
} = require("../../controller/payment/razorpayController");
// Public: guest checkout has no login token. The Razorpay HMAC signature
// (checked in the controller) is what authenticates this call.
router.post("/razorpay/verify", verifyPayment);

module.exports = router;
