import Razorpay from "razorpay";

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

export const createRentalOrder = async (c) => {
  try {
    const body = await c.req.json();
    const { productId, pricingType, duration, startTime, endTime, handoverType, renterMobile } = body;

    if (!productId || !pricingType || !duration || !renterMobile) {
      return c.json({
        success: false,
        message: "Missing required fields: productId, pricingType, duration, and renterMobile.",
      }, 400);
    }

    const result = await withDatabase(mongoUri, async (db) => {
      const productsCollection = db.collection("rental-products");
      const bookingsCollection = db.collection("rental-bookings");

      // 1. Fetch product to get the real price & deposit (never trust frontend amount)
      const product = await productsCollection.findOne({ _id: new ObjectId(productId) });
      if (!product) {
        throw new Error("Product not found");
      }

      // 2. Calculate pricing (safetyFee is 0 for now)
      const rate = pricingType === "DAILY" ? Number(product.dailyRate) : Number(product.hourlyRate);
      const rentAmount = rate * Number(duration);
      const safetyFee = 0;
      const depositAmount = Number(product.depositAmount || 0);
      const totalAmount = rentAmount + safetyFee + depositAmount;

      // 3. Create Order in Razorpay (amount must be in paise)
      const receiptId = `RENT-${Date.now()}`;
      const razorpayOrder = await razorpay.orders.create({
        amount: Math.round(totalAmount * 100),
        currency: "INR",
        receipt: receiptId,
        notes: {
          productId: productId,
          renterMobile: String(renterMobile).trim(),
        },
      });

      // 4. Save pending booking in MongoDB
      const bookingRecord = {
        bookingId: receiptId,
        razorpayOrderId: razorpayOrder.id,
        productId: new ObjectId(productId),
        ownerMobile: product.ownerMobile,
        renterMobile: String(renterMobile).trim(),
        pricingType,
        duration: Number(duration),
        startTime,
        endTime,
        handoverType: handoverType || "SELF_PICKUP",
        pricing: {
          rentAmount,
          safetyFee,
          depositAmount,
          totalAmount,
        },
        paymentStatus: "PENDING",
        bookingStatus: "PENDING_PAYMENT",
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      await bookingsCollection.insertOne(bookingRecord);

      return {
        bookingId: receiptId,
        orderId: razorpayOrder.id,
        amount: razorpayOrder.amount, // in paise
        currency: razorpayOrder.currency,
        keyId: process.env.RAZORPAY_KEY_ID,
      };
    });

    return c.json({
      success: true,
      message: "Razorpay order created successfully.",
      data: result,
    }, 201);

  } catch (error) {
    console.error("❌ Create Rental Order Error:", error);
    return c.json({
      success: false,
      message: "Failed to create rental order",
      error: error.message,
    }, 500);
  }
};