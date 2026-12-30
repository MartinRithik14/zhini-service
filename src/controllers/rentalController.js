import { withDatabase } from '../utils/config.js';
import { ObjectId } from "mongodb";
import Razorpay from "razorpay";
import crypto from "crypto";
import { notifyUserByMobile } from "../utils/fcmHelper.js";

import { uploadToR2 } from "../services/r2.service.js";

const mongoUri = process.env.MONGODB_URI;



export const publishRentalProduct = async (c) => {
  try {
    // 1. Parse multipart/form-data (all: true groups multiple files under the same "images" key into an array)
    const contentType = (c.req.header("content-type") || "").toLowerCase();
    const body = contentType.includes("multipart/form-data")
      ? await c.req.parseBody({ all: true })
      : await c.req.json().catch(() => ({}));

    const {
      homeId,
      ownerMobile,
      title,
      description,
      category,
      condition,
      size,
      weightKg,
      dailyRate,
      dailyRatesafetyFee,
      hourlyRate,
      hourlyRatesafetyFee,
      depositAmount,
      availableFrom,
      availableTo,
      handoverType, // "SELF_PICKUP" or "THIRD_PARTY_DELIVERY"
      images: rawImages,
    } = body;

    // 2. Basic validations
    if (!homeId || !title || !category) {
      return c.json(
        {
          success: false,
          message: "Missing required fields: homeId, title, and category are required.",
        },
        400
      );
    }

    if (!ObjectId.isValid(homeId)) {
      return c.json({ success: false, message: "Invalid homeId format." }, 400);
    }

    // 3. Normalize incoming images to an array and upload all to R2
    const fileList = Array.isArray(rawImages) ? rawImages : rawImages ? [rawImages] : [];
    const validFiles = fileList.filter((file) => file && typeof file !== "string" && file.name);

    const uploadedUrls = await Promise.all(
      validFiles.map((file) =>
        uploadToR2(file, { homeId: String(homeId), folder: "rental-images" })
      )
    );
    const images = uploadedUrls.filter(Boolean);

    // 4. Fetch home location & save rental product
    const savedProduct = await withDatabase(mongoUri, async (db) => {
      const homesCol = db.collection("homes");
      const rentalsCol = db.collection("rental-products");

      const home = await homesCol.findOne({ _id: new ObjectId(homeId) });
      if (!home) {
        return { error: "Home not found for the given homeId.", status: 404 };
      }

      if (!home.location && (home.latitude == null || home.longitude == null)) {
        return {
          error: "This home does not have latitude/longitude saved yet.",
          status: 400,
        };
      }

      const location =
        home.location || {
          type: "Point",
          coordinates: [Number(home.longitude), Number(home.latitude)],
        };

      const now = new Date().toISOString();

      const productDoc = {
        homeId: home._id,
        ownerId: home.ownerId || null,
        ownerMobile: ownerMobile ? String(ownerMobile).trim() : null,
        title: String(title).trim(),
        description: description ? String(description).trim() : "",
        category: String(category).trim(),
        condition: condition ? String(condition).trim() : "Good",
        size: size ? String(size).trim() : null,
        weightKg: weightKg !== undefined && weightKg !== "" ? Number(weightKg) : null,
        dailyRate: dailyRate !== undefined && dailyRate !== "" ? Number(dailyRate) : 0,
        hourlyRate: hourlyRate !== undefined && hourlyRate !== "" ? Number(hourlyRate) : 0,
        dailyRatesafetyFee: dailyRatesafetyFee !== undefined && dailyRatesafetyFee !== "" ? Number(dailyRatesafetyFee) : 0,
        hourlyRatesafetyFee: hourlyRatesafetyFee !== undefined && hourlyRatesafetyFee !== "" ? Number(hourlyRatesafetyFee) : 0,
        depositAmount: depositAmount !== undefined && depositAmount !== "" ? Number(depositAmount) : 0,
        availableFrom: availableFrom || null,
        availableTo: availableTo || null,
        handoverType: handoverType || "SELF_PICKUP",
        images, // array of R2 URLs ready for mobile to load
        location,
        latitude: home.latitude ?? location.coordinates[1],
        longitude: home.longitude ?? location.coordinates[0],
        pincode: home.pincode || null,
        isAvailable: true,
        status: "ACTIVE",
        createdAt: now,
        updatedAt: now,
      };

      const result = await rentalsCol.insertOne(productDoc);
      return { ...productDoc, _id: result.insertedId };
    });

    if (savedProduct.error) {
      return c.json(
        { success: false, message: savedProduct.error },
        savedProduct.status
      );
    }

    return c.json(
      {
        success: true,
        message: "Rental product published successfully.",
        data: savedProduct,
      },
      201
    );
  } catch (error) {
    console.error("❌ Publish Rental Product Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to publish rental product.",
        error: error.message,
      },
      500
    );
  }
};


//Razorpay Integration =============================================================
const generateOtp = () => crypto.randomInt(100000, 999999).toString();

const getRazorpayClient = () => {
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
};

export const createRentalOrder = async (c) => {
  try {
    const body = await c.req.json();
    const {
      productId,
      renterHomeId,
      renterMobile,
      rentAmount,
      depositAmount,
      safetyFee = 0,
      startDate,
      endDate,
    } = body;

    // 1. Basic input validation
    if (!productId || !ObjectId.isValid(productId)) {
      return c.json({ success: false, message: "Valid productId is required." }, 400);
    }

    const cleanRenterMobile = (renterMobile || c.req.header("x-user-phone") || "")
      .toString()
      .trim();

    if (!cleanRenterMobile) {
      return c.json({ success: false, message: "renterMobile is required." }, 400);
    }

    const parsedRent = Number(rentAmount);
    const parsedDeposit = Number(depositAmount);
    const parsedSafetyFee = Number(safetyFee);

    if (isNaN(parsedRent) || parsedRent <= 0) {
      return c.json({ success: false, message: "rentAmount must be greater than 0." }, 400);
    }
    if (isNaN(parsedDeposit) || parsedDeposit < 0) {
      return c.json({ success: false, message: "depositAmount must be 0 or greater." }, 400);
    }
    if (isNaN(parsedSafetyFee) || parsedSafetyFee < 0) {
      return c.json({ success: false, message: "safetyFee must be 0 or greater." }, 400);
    }

    const totalAmount = parsedRent + parsedDeposit + parsedSafetyFee;
    const totalAmountPaise = Math.round(totalAmount * 100);

    const result = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const rentalsCol = db.collection("rental-products");
      const bookingsCol = db.collection("rental-bookings");

      // 2. Verify product exists & get owner details
      const product = await rentalsCol.findOne({ _id: new ObjectId(productId) });
      if (!product) {
        return { error: "Rental product not found.", status: 404 };
      }

      if (!product.isAvailable || product.status !== "ACTIVE") {
        return { error: "This product is currently not available for rent.", status: 400 };
      }

      // 3. Create Razorpay Order
      const razorpay = getRazorpayClient();
      const receiptId = `rent_${Date.now()}`;

      const razorpayOrder = await razorpay.orders.create({
        amount: totalAmountPaise,
        currency: "INR",
        receipt: receiptId,
        notes: {
          productId: productId.toString(),
          renterMobile: cleanRenterMobile,
          ownerMobile: String(product.ownerMobile || ""),
        },
      });

      const now = new Date().toISOString();

      // 4. Save booking record in MongoDB
      const bookingDoc = {
        productId: product._id,
        productTitle: product.title || "",
        ownerId: product.ownerId || null,
        ownerMobile: String(product.ownerMobile || ""),
        renterHomeId:
          renterHomeId && ObjectId.isValid(renterHomeId)
            ? new ObjectId(renterHomeId)
            : null,
        renterMobile: cleanRenterMobile,
        startDate: startDate || null,
        endDate: endDate || null,

        // Amounts (stored in INR)
        rentAmount: parsedRent,
        depositAmount: parsedDeposit,
        safetyFee: parsedSafetyFee,
        totalAmount,

        // Razorpay tracking
        razorpayOrderId: razorpayOrder.id,
        razorpayPaymentId: null,
        razorpayRefundId: null,
        receiptId,

        // Flow state
        status: "PAYMENT_PENDING",
        ownerResponseDeadline: null, // Set to now + 1 hour once payment webhook confirms
        ownerRespondedAt: null,
        pickupOtp: null,
        returnOtp: null,

        createdAt: now,
        updatedAt: now,
      };

      const insertResult = await bookingsCol.insertOne(bookingDoc);

      return {
        bookingId: insertResult.insertedId.toString(),
        razorpayOrderId: razorpayOrder.id,
        amountPaise: razorpayOrder.amount,
        currency: razorpayOrder.currency,
        totalAmount,
        rentAmount: parsedRent,
        depositAmount: parsedDeposit,
        safetyFee: parsedSafetyFee,
        keyId: process.env.RAZORPAY_KEY_ID, // Mobile needs this to open Razorpay Checkout
      };
    });

    if (result.error) {
      return c.json({ success: false, message: result.error }, result.status);
    }

    return c.json(
      {
        success: true,
        message: "Rental order created. Complete payment to notify owner.",
        data: result,
      },
      201
    );
  } catch (error) {
    console.error("❌ Create Rental Order Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to create rental order.",
        error: error.message,
      },
      500
    );
  }
};



/**
 * Step 2: Razorpay Webhook Handler
 * POST /rental/webhooks/razorpay
 * Header required: x-razorpay-signature
 */
export const razorpayWebhook = async (c) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error("❌ RAZORPAY_WEBHOOK_SECRET is missing from environment variables.");
      return c.json({ success: false, message: "Webhook secret not configured." }, 500);
    }

    // 1. Read RAW body (must be raw text before JSON.parse for HMAC verification)
    const rawBody = await c.req.text();
    const signature = c.req.header("x-razorpay-signature");

    if (!signature) {
      return c.json({ success: false, message: "Missing x-razorpay-signature header." }, 400);
    }

    // 2. Verify HMAC-SHA256 signature safely using timingSafeEqual
    const expectedSignature = crypto
      .createHmac("sha256", webhookSecret)
      .update(rawBody)
      .digest("hex");

    const sigBuffer = Buffer.from(signature, "utf8");
    const expectedBuffer = Buffer.from(expectedSignature, "utf8");

    if (
      sigBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(sigBuffer, expectedBuffer)
    ) {
      console.warn("⚠️ Invalid Razorpay webhook signature received.");
      return c.json({ success: false, message: "Invalid webhook signature." }, 400);
    }

    // 3. Parse verified payload
    const event = JSON.parse(rawBody);
    const eventType = event?.event;
    const paymentEntity = event?.payload?.payment?.entity;
    const refundEntity = event?.payload?.refund?.entity;

    const isPaymentEvent =
      eventType === "payment.captured" || eventType === "payment.failed";
    const isRefundEvent =
      eventType === "refund.processed" || eventType === "refund.failed";

    if (!isPaymentEvent && !isRefundEvent) {
      return c.json({ success: true, message: `Ignored event: ${eventType}` }, 200);
    }

    if (isPaymentEvent && (!paymentEntity || !paymentEntity.order_id)) {
      return c.json({ success: true, message: "No payment order_id found on event." }, 200);
    }

    if (isRefundEvent && (!refundEntity || !refundEntity.id)) {
      return c.json({ success: true, message: "No refund id found on event." }, 200);
    }

    await withDatabase(process.env.MONGODB_URI, async (db) => {
      const bookingsCol = db.collection("rental-bookings");
      const jobsQueue = db.collection("jobs_queue");
      const nowDate = new Date();
      const now = nowDate.toISOString();

      // 4. Payment Captured -> Move to AWAITING_OWNER, enqueue 1-hour timeout job & notify owner
      if (eventType === "payment.captured") {
        const razorpayOrderId = paymentEntity.order_id;
        const razorpayPaymentId = paymentEntity.id;
        const oneHourDate = new Date(nowDate.getTime() + 60 * 60 * 1000);
        const oneHourLater = oneHourDate.toISOString();

        const result = await bookingsCol.findOneAndUpdate(
          {
            razorpayOrderId,
            status: "PAYMENT_PENDING", // Prevents duplicate webhooks from resetting the timer
          },
          {
            $set: {
              status: "AWAITING_OWNER",
              razorpayPaymentId,
              paymentCapturedAt: now,
              ownerResponseDeadline: oneHourLater,
              updatedAt: now,
            },
          },
          { returnDocument: "after" }
        );

        const updatedBooking = result?.value !== undefined ? result.value : result;

        if (updatedBooking) {
          await jobsQueue.insertOne({
            taskType: "RENTAL_OWNER_TIMEOUT",
            bookingId: updatedBooking._id,
            razorpayOrderId,
            status: "pending",
            runAt: oneHourDate,
            lastRunAt: null,
            lockedAt: null,
            lastError: null,
            attempts: 0,
            createdAt: nowDate,
          });

          console.log(
            `✅ Payment captured for ${razorpayOrderId}. Timeout job queued for: ${oneHourLater}`
          );

          if (updatedBooking.ownerMobile) {
            await notifyUserByMobile(updatedBooking.ownerMobile.toString().trim(), {
              title: "New Paid Rental Request!",
              body: `You have 1 hour to accept or reject a booking for ${updatedBooking.productTitle || "your product"
                } (₹${updatedBooking.totalAmount}).`,
              data: {
                type: "NEW_RENTAL_REQUEST",
                bookingId: String(updatedBooking._id),
                ownerResponseDeadline: oneHourLater,
              },
            }).catch((err) =>
              console.error(
                `⚠️ [FCM Failed] Owner ${updatedBooking.ownerMobile}:`,
                err.message
              )
            );
          }
        }
      }

      // 5. Payment Failed -> Mark booking as PAYMENT_FAILED
      else if (eventType === "payment.failed") {
        const razorpayOrderId = paymentEntity.order_id;
        const razorpayPaymentId = paymentEntity.id;

        await bookingsCol.updateOne(
          {
            razorpayOrderId,
            status: "PAYMENT_PENDING",
          },
          {
            $set: {
              status: "PAYMENT_FAILED",
              razorpayPaymentId,
              updatedAt: now,
            },
          }
        );
        console.log(`❌ Payment failed for ${razorpayOrderId}`);
      }

      // 6. Refund Processed / Failed -> Sync depositRefundStatus (or full refund status)
      else if (isRefundEvent) {
        const refundId = refundEntity.id;
        const paymentId = refundEntity.payment_id;
        const newRefundStatus =
          eventType === "refund.processed" ? "PROCESSED" : "FAILED";

        const booking = await bookingsCol.findOne({
          $or: [
            { depositRefundId: refundId },
            { razorpayRefundId: refundId },
            ...(paymentId ? [{ razorpayPaymentId: paymentId }] : []),
          ],
        });

        if (booking) {
          const isDepositRefund = booking.depositRefundId === refundId;
          const updateFields = isDepositRefund
            ? {
                depositRefundStatus: newRefundStatus,
                depositRefundUpdatedAt: now,
                updatedAt: now,
              }
            : {
                razorpayRefundId: booking.razorpayRefundId || refundId,
                refundStatus: newRefundStatus,
                updatedAt: now,
              };

          await bookingsCol.updateOne({ _id: booking._id }, { $set: updateFields });

          console.log(
            `${eventType === "refund.processed" ? "✅" : "❌"} Refund ${newRefundStatus} for ${refundId} (booking ${booking._id})`
          );
        } else {
          console.warn(`⚠️ Refund webhook ${refundId} did not match any booking.`);
        }
      }
    });

    // Always return 200 so Razorpay stops retrying
    return c.json({ success: true, received: true }, 200);
  } catch (error) {
    console.error("❌ Razorpay Webhook Error:", error);
    return c.json({ success: false, message: "Webhook processing failed." }, 500);
  }
};

/**
 * Helper: Issue a full refund via Razorpay for a booking
 */
const issueFullRefund = async (booking) => {
  const razorpay = getRazorpayClient();
  const refundAmountPaise = Math.round(Number(booking.totalAmount) * 100);

  return await razorpay.payments.refund(booking.razorpayPaymentId, {
    amount: refundAmountPaise,
    speed: "normal",
    notes: {
      bookingId: booking._id.toString(),
      reason: "Owner rejected or 1-hour response window expired",
    },
  });
};

/**
 * Step 3: Owner Accepts or Rejects a Paid Rental Booking
 * POST /rental/bookings/:bookingId/respond
 * Body: { action: "ACCEPT" | "REJECT", ownerMobile }
 */
export const respondToRentalBooking = async (c) => {
  try {
    const bookingId = c.req.param("bookingId");
    const body = await c.req.json();
    const action = (body.action || "").toString().trim().toUpperCase();
    const ownerMobile = (body.ownerMobile || c.req.header("x-user-phone") || "")
      .toString()
      .trim();

    if (!bookingId || !ObjectId.isValid(bookingId)) {
      return c.json({ success: false, message: "Valid bookingId is required." }, 400);
    }

    if (!["ACCEPT", "REJECT"].includes(action)) {
      return c.json(
        { success: false, message: 'action must be either "ACCEPT" or "REJECT".' },
        400
      );
    }

    if (!ownerMobile) {
      return c.json({ success: false, message: "ownerMobile is required." }, 400);
    }

    const result = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const bookingsCol = db.collection("rental-bookings");
      const jobsQueue = db.collection("jobs_queue");
      const booking = await bookingsCol.findOne({ _id: new ObjectId(bookingId) });

      if (!booking) {
        return { error: "Booking not found.", status: 404 };
      }

      if (String(booking.ownerMobile) !== ownerMobile) {
        return { error: "Unauthorized: You are not the owner of this product.", status: 403 };
      }

      if (booking.status !== "AWAITING_OWNER") {
        return {
          error: `Booking cannot be updated because its current status is ${booking.status}.`,
          status: 400,
        };
      }

      const nowDate = new Date();
      const now = nowDate.toISOString();

      // Helper to cancel the queued 1-hour timeout job
      const cancelTimeoutJob = async () => {
        await jobsQueue.updateOne(
          {
            taskType: "RENTAL_OWNER_TIMEOUT",
            bookingId: booking._id,
            status: "pending",
          },
          {
            $set: {
              status: "cancelled",
              lastRunAt: nowDate,
              lockedAt: null,
            },
          }
        );
      };

      // Check if 1-hour window already expired
      if (
        booking.ownerResponseDeadline &&
        nowDate > new Date(booking.ownerResponseDeadline)
      ) {
        const refund = await issueFullRefund(booking);

        await bookingsCol.updateOne(
          { _id: booking._id, status: "AWAITING_OWNER" },
          {
            $set: {
              status: "EXPIRED_REFUNDED",
              razorpayRefundId: refund.id,
              refundedAt: now,
              updatedAt: now,
            },
          }
        );

        await cancelTimeoutJob();

        return {
          error: "Response window expired (1 hour passed). Full refund initiated to renter.",
          status: 400,
        };
      }

      // Happy Path: Owner Accepts
      if (action === "ACCEPT") {
        const pickupOtp = generateOtp();

        await bookingsCol.updateOne(
          { _id: booking._id, status: "AWAITING_OWNER" },
          {
            $set: {
              status: "ACCEPTED",
              pickupOtp,
              ownerRespondedAt: now,
              updatedAt: now,
            },
          }
        );

        await cancelTimeoutJob();

        return {
          bookingId: booking._id.toString(),
          status: "ACCEPTED",
          message: "Booking accepted successfully.",
        };
      }

      // Reject Path: Owner Rejects -> Full Refund to Renter
      const refund = await issueFullRefund(booking);

      await bookingsCol.updateOne(
        { _id: booking._id, status: "AWAITING_OWNER" },
        {
          $set: {
            status: "REJECTED",
            ownerRespondedAt: now,
            razorpayRefundId: refund.id,
            refundedAt: now,
            updatedAt: now,
          },
        }
      );

      await cancelTimeoutJob();

      return {
        bookingId: booking._id.toString(),
        status: "REJECTED",
        razorpayRefundId: refund.id,
        refundedAmount: booking.totalAmount,
        message: "Booking rejected. Full refund initiated to renter.",
      };
    });

    if (result.error) {
      return c.json({ success: false, message: result.error }, result.status);
    }

    return c.json({ success: true, data: result }, 200);
  } catch (error) {
    console.error("❌ Respond To Rental Booking Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to process owner response.",
        error: error.message,
      },
      500
    );
  }
};

/**
 * Helper: Refund ONLY the security deposit to the renter
 */
const issueDepositRefund = async (booking) => {
  const razorpay = getRazorpayClient();
  const depositPaise = Math.round(Number(booking.depositAmount) * 100);

  return await razorpay.payments.refund(booking.razorpayPaymentId, {
    amount: depositPaise,
    speed: "normal",
    notes: {
      bookingId: booking._id.toString(),
      reason: "Rental returned — security deposit refund",
    },
  });
};

/**
 * Helper: Payout rentAmount to owner via RazorpayX
 * Uses Basic Auth with RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET + RAZORPAYX_ACCOUNT_NUMBER
 */
const issueOwnerPayout = async (booking, ownerPayoutDetails) => {
  const accountNumber = process.env.RAZORPAYX_ACCOUNT_NUMBER;
  if (!accountNumber) {
    return { skipped: true, reason: "RAZORPAYX_ACCOUNT_NUMBER not configured yet" };
  }

  const rentPaise = Math.round(Number(booking.rentAmount) * 100);
  const authHeader = Buffer.from(
    `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`
  ).toString("base64");

  const payload = {
    account_number: accountNumber,
    amount: rentPaise,
    currency: "INR",
    mode: ownerPayoutDetails.mode || "UPI", // "UPI" or "IMPS" / "NEFT"
    purpose: "payout",
    queue_if_low_balance: true,
    reference_id: `rent_payout_${booking._id.toString()}`,
    narration: `Rent payout ${booking._id.toString().slice(-6)}`,
    fund_account: ownerPayoutDetails.fundAccountPayload,
  };

  const response = await fetch("https://api.razorpay.com/v1/payouts", {
    method: "POST",
    headers: {
      Authorization: `Basic ${authHeader}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data?.error?.description || "RazorpayX payout failed");
  }

  return data;
};

/**
 * Step 4: Rental Return Complete — Refund Deposit to Renter & Payout Rent to Owner
 * POST /rental/bookings/:bookingId/complete
 * Body: { ownerMobile, ownerUpiId?, ownerAccountNumber?, ownerIfsc?, ownerName? }
 */
export const completeRentalReturn = async (c, parsedBody = null) => {
  try {
    const bookingId = c.req.param("bookingId");
    const body = parsedBody ?? (await c.req.json());
    const ownerMobile = (body.ownerMobile || c.req.header("x-user-phone") || "")
      .toString()
      .trim();

    if (!bookingId || !ObjectId.isValid(bookingId)) {
      return c.json({ success: false, message: "Valid bookingId is required." }, 400);
    }

    if (!ownerMobile) {
      return c.json({ success: false, message: "ownerMobile is required." }, 400);
    }

    const result = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const bookingsCol = db.collection("rental-bookings");
      const booking = await bookingsCol.findOne({ _id: new ObjectId(bookingId) });

      if (!booking) {
        return { error: "Booking not found.", status: 404 };
      }

      if (String(booking.ownerMobile) !== ownerMobile) {
        return { error: "Unauthorized: You are not the owner of this product.", status: 403 };
      }

      if (!["ACCEPTED", "ACTIVE_RENTAL"].includes(booking.status)) {
        return {
          error: `Booking cannot be completed because its current status is ${booking.status}.`,
          status: 400,
        };
      }

      if (!booking.razorpayPaymentId) {
        return { error: "No captured Razorpay payment found for this booking.", status: 400 };
      }

      const now = new Date().toISOString();

      // 1. Refund security deposit to renter (if deposit > 0)
      let depositRefundId = null;
      let depositRefundStatus = "NOT_APPLICABLE";

      if (Number(booking.depositAmount) > 0) {
        const depositRefund = await issueDepositRefund(booking);
        depositRefundId = depositRefund.id;
        depositRefundStatus = "INITIATED";
      }

      // 2. Payout rentAmount to owner (UPI or Bank Account via RazorpayX)
      let ownerPayoutId = null;
      let ownerPayoutStatus = "PENDING_MANUAL";
      let payoutNote = null;

      if (Number(booking.rentAmount) > 0) {
        const hasUpi = Boolean(body.ownerUpiId);
        const hasBank = Boolean(body.ownerAccountNumber && body.ownerIfsc);

        if (hasUpi || hasBank) {
          const fundAccountPayload = hasUpi
            ? {
              account_type: "vpa",
              vpa: { address: body.ownerUpiId.toString().trim() },
              contact: {
                name: body.ownerName || "Rental Owner",
                contact: ownerMobile,
                type: "vendor",
              },
            }
            : {
              account_type: "bank_account",
              bank_account: {
                name: body.ownerName || "Rental Owner",
                ifsc: body.ownerIfsc.toString().trim(),
                account_number: body.ownerAccountNumber.toString().trim(),
              },
              contact: {
                name: body.ownerName || "Rental Owner",
                contact: ownerMobile,
                type: "vendor",
              },
            };

          try {
            const payout = await issueOwnerPayout(booking, {
              mode: hasUpi ? "UPI" : "IMPS",
              fundAccountPayload,
            });

            if (payout.skipped) {
              payoutNote = payout.reason;
            } else {
              ownerPayoutId = payout.id;
              ownerPayoutStatus = payout.status || "PROCESSING";
            }
          } catch (payoutErr) {
            // Keep deposit refund intact and flag payout for retry/manual handling
            console.error(
              `⚠️ Owner payout failed for booking ${booking._id}:`,
              payoutErr.message
            );
            ownerPayoutStatus = "FAILED";
            payoutNote = payoutErr.message;
          }
        } else {
          payoutNote = "No owner UPI ID or bank account provided; payout queued manually.";
        }
      }

      // 3. Mark booking COMPLETED
      await bookingsCol.updateOne(
        { _id: booking._id },
        {
          $set: {
            status: "COMPLETED",
            depositRefundId,
            depositRefundStatus,
            ownerPayoutId,
            ownerPayoutStatus,
            payoutNote,
            completedAt: now,
            updatedAt: now,
          },
        }
      );

      return {
        bookingId: booking._id.toString(),
        status: "COMPLETED",
        depositAmountRefunded: Number(booking.depositAmount) || 0,
        depositRefundId,
        depositRefundStatus,
        rentAmountPayout: Number(booking.rentAmount) || 0,
        ownerPayoutId,
        ownerPayoutStatus,
        payoutNote,
      };
    });

    if (result.error) {
      return c.json({ success: false, message: result.error }, result.status);
    }

    return c.json(
      {
        success: true,
        message: "Rental completed. Deposit refund and owner payout processed.",
        data: result,
      },
      200
    );
  } catch (error) {
    console.error("❌ Complete Rental Return Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to complete rental return.",
        error: error.message,
      },
      500
    );
  }
};


// Small helper to accept 1 or many File objects from multipart/form-data
const extractImageFiles = (field) => {
  if (!field) return [];
  const items = Array.isArray(field) ? field : [field];
  return items.filter((item) => item instanceof File && item.size > 0);
};

// Small helper to resolve owner's homeId for the R2 path: homes/<homeId>/product-safety/...
const resolveHomeIdForBooking = async (db, booking) => {
  if (booking.homeId) return booking.homeId.toString();
  if (booking.ownerHomeId) return booking.ownerHomeId.toString();

  if (booking.productId && ObjectId.isValid(booking.productId)) {
    const product = await db.collection("rental-products").findOne(
      { _id: new ObjectId(booking.productId) },
      { projection: { homeId: 1 } }
    );
    if (product?.homeId) return product.homeId.toString();
  }

  return null;
};

export const verifyPickupOtp = async (c) => {
  try {
    const bookingId = c.req.param("bookingId");
    const contentType = c.req.header("content-type") || "";
    const body = contentType.includes("multipart/form-data")
      ? await c.req.parseBody({ all: true })
      : await c.req.json();

    const otp = (body.otp || "").toString().trim();
    const ownerMobile = (body.ownerMobile || c.req.header("x-user-phone") || "")
      .toString()
      .trim();
    const beforeImageFiles = extractImageFiles(body.beforeImages);

    if (!bookingId || !ObjectId.isValid(bookingId)) {
      return c.json({ success: false, message: "Valid bookingId is required." }, 400);
    }

    if (!otp) {
      return c.json({ success: false, message: "otp is required." }, 400);
    }

    if (!ownerMobile) {
      return c.json({ success: false, message: "ownerMobile is required." }, 400);
    }

    if (beforeImageFiles.length === 0) {
      return c.json(
        { success: false, message: "At least one beforeImages photo is required." },
        400
      );
    }

    const result = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const bookingsCol = db.collection("rental-bookings");
      const booking = await bookingsCol.findOne({ _id: new ObjectId(bookingId) });

      if (!booking) {
        return { error: "Booking not found.", status: 404 };
      }

      if (String(booking.ownerMobile) !== ownerMobile) {
        return { error: "Unauthorized: You are not the owner of this product.", status: 403 };
      }

      if (booking.status !== "ACCEPTED") {
        return {
          error: `Pickup cannot be verified because current status is ${booking.status}.`,
          status: 400,
        };
      }

      if (!booking.pickupOtp || String(booking.pickupOtp) !== otp) {
        return { error: "Invalid pickup OTP.", status: 400 };
      }

      // Upload only after OTP & status are verified (no orphan R2 files)
      const homeId = await resolveHomeIdForBooking(db, booking);
      const uploadedBeforeUrls = (
        await Promise.all(
          beforeImageFiles.map((file) =>
            uploadToR2(file, {
              homeId,
              folder: `product-safety/${bookingId}/before`,
            })
          )
        )
      ).filter(Boolean);

      if (uploadedBeforeUrls.length === 0) {
        return { error: "Failed to upload beforeImages.", status: 500 };
      }

      const now = new Date().toISOString();
      const returnOtp = generateOtp();

      await bookingsCol.updateOne(
        { _id: booking._id, status: "ACCEPTED" },
        {
          $set: {
            status: "ACTIVE_RENTAL",
            pickupVerifiedAt: now,
            pickupOtp: null, // Clear used OTP
            returnOtp,       // Ready for when renter returns the item
            beforeImages: uploadedBeforeUrls,
            updatedAt: now,
          },
        }
      );

      return {
        bookingId: booking._id.toString(),
        status: "ACTIVE_RENTAL",
        pickupVerifiedAt: now,
        beforeImages: uploadedBeforeUrls,
      };
    });

    if (result.error) {
      return c.json({ success: false, message: result.error }, result.status);
    }

    return c.json(
      {
        success: true,
        message: "Pickup verified. Rental is now active.",
        data: result,
      },
      200
    );
  } catch (error) {
    console.error("❌ Verify Pickup OTP Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to verify pickup OTP.",
        error: error.message,
      },
      500
    );
  }
};


/**
- Step 5B: Verify Return OTP when item is returned, then settle deposit & rent
- POST /rental/bookings/:bookingId/verify-return
- Form-data: { otp, ownerMobile, afterImages (1+ files), ownerUpiId?, ownerAccountNumber?, ownerIfsc?, ownerName? }
 */
export const verifyReturnOtp = async (c) => {
  try {
    const bookingId = c.req.param("bookingId");
    const contentType = c.req.header("content-type") || "";
    const body = contentType.includes("multipart/form-data")
      ? await c.req.parseBody({ all: true })
      : await c.req.json();

    const otp = (body.otp || "").toString().trim();
    const ownerMobile = (body.ownerMobile || c.req.header("x-user-phone") || "")
      .toString()
      .trim();
    const afterImageFiles = extractImageFiles(body.afterImages);

    if (!bookingId || !ObjectId.isValid(bookingId)) {
      return c.json({ success: false, message: "Valid bookingId is required." }, 400);
    }

    if (!otp) {
      return c.json({ success: false, message: "otp is required." }, 400);
    }

    if (!ownerMobile) {
      return c.json({ success: false, message: "ownerMobile is required." }, 400);
    }

    if (afterImageFiles.length === 0) {
      return c.json(
        { success: false, message: "At least one afterImages photo is required." },
        400
      );
    }

    const check = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const bookingsCol = db.collection("rental-bookings");
      const booking = await bookingsCol.findOne({ _id: new ObjectId(bookingId) });

      if (!booking) {
        return { error: "Booking not found.", status: 404 };
      }

      if (String(booking.ownerMobile) !== ownerMobile) {
        return { error: "Unauthorized: You are not the owner of this product.", status: 403 };
      }

      if (booking.status !== "ACTIVE_RENTAL") {
        return {
          error: `Return cannot be verified because current status is ${booking.status}.`,
          status: 400,
        };
      }

      if (!booking.returnOtp || String(booking.returnOtp) !== otp) {
        return { error: "Invalid return OTP.", status: 400 };
      }

      // Upload only after OTP & status are verified (no orphan R2 files)
      const homeId = await resolveHomeIdForBooking(db, booking);
      const uploadedAfterUrls = (
        await Promise.all(
          afterImageFiles.map((file) =>
            uploadToR2(file, {
              homeId,
              folder: `product-safety/${bookingId}/after`,
            })
          )
        )
      ).filter(Boolean);

      if (uploadedAfterUrls.length === 0) {
        return { error: "Failed to upload afterImages.", status: 500 };
      }

      const now = new Date().toISOString();

      await bookingsCol.updateOne(
        { _id: booking._id, status: "ACTIVE_RENTAL" },
        {
          $set: {
            returnVerifiedAt: now,
            returnOtp: null, // Clear used OTP
            afterImages: uploadedAfterUrls,
            updatedAt: now,
          },
        }
      );

      return { verified: true, afterImages: uploadedAfterUrls };
    });

    if (check.error) {
      return c.json({ success: false, message: check.error }, check.status);
    }

    // Reuse Step 4 to refund deposit to renter & pay out rent to owner
    return await completeRentalReturn(c, body);
  } catch (error) {
    console.error("❌ Verify Return OTP Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to verify return OTP.",
        error: error.message,
      },
      500
    );
  }
};


//End of Razorpay Integration

export const getNearbyRentalProducts = async (c) => {
  try {
    const homeId = c.req.query("homeId");
    const rawRadius = c.req.query("radiusKm") ?? c.req.query("range");

    if (!homeId || !ObjectId.isValid(homeId)) {
      return c.json(
        { success: false, message: "A valid homeId query parameter is required." },
        400
      );
    }

    const parsedRadius = Number(rawRadius);
    if (!rawRadius || isNaN(parsedRadius) || parsedRadius <= 0) {
      return c.json(
        { success: false, message: "A valid positive radiusKm query parameter is required." },
        400
      );
    }

    const radiusKm = Math.min(parsedRadius, 50); // max 50 km
    const requesterHomeObjId = new ObjectId(homeId);

    const result = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const homesCol = db.collection("homes");
      const rentalsCol = db.collection("rental-products");

      // 1. Get renter's location from homes
      const requesterHome = await homesCol.findOne({ _id: requesterHomeObjId });
      if (!requesterHome) {
        return { error: "Home not found for the given homeId.", status: 404 };
      }

      const coordinates =
        requesterHome.location?.coordinates ||
        (requesterHome.longitude != null && requesterHome.latitude != null
          ? [Number(requesterHome.longitude), Number(requesterHome.latitude)]
          : null);

      if (!coordinates || coordinates.length !== 2) {
        return {
          error: "This home does not have latitude/longitude saved yet.",
          status: 400,
        };
      }

      // 2. Find nearby products within radiusKm (excluding own home's items)
      const products = await rentalsCol
        .aggregate([
          {
            $geoNear: {
              near: { type: "Point", coordinates },
              distanceField: "distanceMeters",
              maxDistance: radiusKm * 1000,
              spherical: true,
              query: {
                homeId: { $ne: requesterHomeObjId },
                isAvailable: true,
                status: "ACTIVE",
              },
            },
          },
          {
            $lookup: {
              from: "users",
              let: { oId: "$ownerId", oMobile: "$ownerMobile" },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $or: [
                        { $and: [{ $ne: ["$$oId", null] }, { $eq: ["$_id", "$$oId"] }] },
                        {
                          $and: [
                            { $ne: ["$$oMobile", null] },
                            { $eq: ["$mobile", "$$oMobile"] },
                          ],
                        },
                      ],
                    },
                  },
                },
                { $project: { _id: 0, name: 1, isVerified: 1 } },
              ],
              as: "ownerInfo",
            },
          },
          {
            $addFields: {
              ownerDoc: { $arrayElemAt: ["$ownerInfo", 0] },
            },
          },
          {
            $project: {
              _id: 1,
              productId: { $toString: "$_id" },
              title: 1,
              description: { $ifNull: ["$description", ""] },
              category: 1,
              condition: 1,
              size: 1,
              weightKg: 1,
              dailyRate: 1,
              hourlyRate: 1,
              depositAmount: 1,
              dailyRatesafetyFee: 1,
              hourlyRatesafetyFee: 1,
              availableFrom: 1,
              availableTo: 1,
              isAvailable: 1,
              handoverType: 1,
              images: 1,
              pincode: 1,
              latitude: { $arrayElemAt: ["$location.coordinates", 1] },
              longitude: { $arrayElemAt: ["$location.coordinates", 0] },
              distanceKm: { $round: [{ $divide: ["$distanceMeters", 1000] }, 2] },
              ownerName: { $ifNull: ["$ownerDoc.name", "Unknown"] },
              ownerIsVerified: { $ifNull: ["$ownerDoc.isVerified", false] },
            },
          },
        ])
        .toArray();

      return { products };
    });

    if (result.error) {
      return c.json({ success: false, message: result.error }, result.status);
    }

    return c.json(
      {
        success: true,
        count: result.products.length,
        radiusKm,
        data: result.products,
      },
      200
    );
  } catch (error) {
    console.error("❌ Get Nearby Rental Products Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to fetch nearby rental products.",
        error: error.message,
      },
      500
    );
  }
};

export const getMyRentalProducts = async (c) => {
  try {
    const rawMobile =
      c.req.query("mobile") ||
      c.req.query("ownerMobile") ||
      c.req.header("x-user-phone") ||
      "";

    const cleanMobile = rawMobile.toString().trim();

    if (!cleanMobile) {
      return c.json(
        { success: false, message: "mobile query parameter is required." },
        400
      );
    }

    const numMobile = Number(cleanMobile);

    const products = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const rentalsCol = db.collection("rental-products");

      return await rentalsCol
        .find({
          $or: [
            { ownerMobile: cleanMobile },
            ...(isNaN(numMobile) ? [] : [{ ownerMobile: numMobile }]),
          ],
        })
        .sort({ createdAt: -1 })
        .project({
          homeId: 1,
          ownerId: 1,
          ownerMobile: 1,
          title: 1,
          description: { $ifNull: ["$description", ""] },
          category: 1,
          condition: 1,
          size: 1,
          weightKg: 1,
          dailyRate: 1,
          hourlyRate: 1,
          depositAmount: 1,
          dailyRatesafetyFee: 1,
          hourlyRatesafetyFee: 1,
          availableFrom: 1,
          availableTo: 1,
          isAvailable: 1,
          status: 1,
          handoverType: 1,
          images: 1,
          pincode: 1,
          latitude: { $arrayElemAt: ["$location.coordinates", 1] },
          longitude: { $arrayElemAt: ["$location.coordinates", 0] },
          createdAt: 1,
          updatedAt: 1,
        })
        .toArray();
    });

    return c.json(
      {
        success: true,
        count: products.length,
        data: products,
      },
      200
    );
  } catch (error) {
    console.error("❌ Get My Rental Products Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to fetch owner rental products.",
        error: error.message,
      },
      500
    );
  }
};

/**
 * Get Rental Bookings for an Owner
 * GET /rental/bookings/owner?ownerMobile=9876543210&status=AWAITING_OWNER
 * Header fallback: x-user-phone
 */
export const getOwnerRentalBookings = async (c) => {
  try {
    const ownerMobile = (
      c.req.query("ownerMobile") ||
      c.req.header("x-user-phone") ||
      ""
    )
      .toString()
      .trim();

    const status = (c.req.query("status") || "").toString().trim().toUpperCase();

    if (!ownerMobile) {
      return c.json(
        { success: false, message: "ownerMobile is required." },
        400
      );
    }

    const ALLOWED_STATUSES = [
      "PAYMENT_PENDING",
      "PAYMENT_FAILED",
      "AWAITING_OWNER",
      "ACCEPTED",
      "REJECTED",
      "EXPIRED_REFUNDED",
      "ACTIVE_RENTAL",
      "COMPLETED",
    ];

    const filter = { ownerMobile };

    if (status) {
      if (!ALLOWED_STATUSES.includes(status)) {
        return c.json(
          {
            success: false,
            message: `Invalid status filter. Allowed values: ${ALLOWED_STATUSES.join(", ")}`,
          },
          400
        );
      }
      filter.status = status;
    }

    const bookings = await withDatabase(process.env.MONGODB_URI, async (db) => {
      return await db
        .collection("rental-bookings")
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();
    });

    const formattedBookings = bookings.map((b) => ({
      ...b,
      _id: b._id.toString(),
      productId: b.productId ? b.productId.toString() : null,
      // Hide raw OTPs from the list response for security
      pickupOtp: undefined,
      returnOtp: undefined,
    }));

    return c.json(
      {
        success: true,
        count: formattedBookings.length,
        data: formattedBookings,
      },
      200
    );
  } catch (error) {
    console.error("❌ Get Owner Rental Bookings Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to fetch owner rental bookings.",
        error: error.message,
      },
      500
    );
  }
};


export const getRenterRentalBookings = async (c) => {
  try {
    const renterMobile = (
      c.req.query("renterMobile") ||
      c.req.header("x-user-phone") ||
      ""
    )
      .toString()
      .trim();

    const status = (c.req.query("status") || "").toString().trim().toUpperCase();

    if (!renterMobile) {
      return c.json(
        { success: false, message: "renterMobile is required." },
        400
      );
    }

    const ALLOWED_STATUSES = [
      "PAYMENT_PENDING",
      "PAYMENT_FAILED",
      "AWAITING_OWNER",
      "ACCEPTED",
      "REJECTED",
      "EXPIRED_REFUNDED",
      "ACTIVE_RENTAL",
      "COMPLETED",
    ];

    const filter = { renterMobile };

    if (status) {
      if (!ALLOWED_STATUSES.includes(status)) {
        return c.json(
          {
            success: false,
            message: `Invalid status filter. Allowed values: ${ALLOWED_STATUSES.join(", ")}`,
          },
          400
        );
      }
      filter.status = status;
    }

    const bookings = await withDatabase(process.env.MONGODB_URI, async (db) => {
      return await db
        .collection("rental-bookings")
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();
    });

    const formattedBookings = bookings.map((b) => ({
      ...b,
      _id: b._id.toString(),
      productId: b.productId ? b.productId.toString() : null,
      // Keep pickupOtp and returnOtp so the renter can share them at handover
    }));

    return c.json(
      {
        success: true,
        count: formattedBookings.length,
        data: formattedBookings,
      },
      200
    );
  } catch (error) {
    console.error("❌ Get Renter Rental Bookings Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to fetch renter rental bookings.",
        error: error.message,
      },
      500
    );
  }
};



export const rateRentalBooking = async (c) => {
  try {
    const bookingId = c.req.param("bookingId");
    if (!bookingId || !ObjectId.isValid(bookingId)) {
      return c.json(
        { success: false, message: "A valid bookingId is required." },
        400
      );
    }

    const body = await c.req.json();
    const reviewerMobile = body?.reviewerMobile?.toString().trim();
    const rating = Number(body?.rating);
    const comment = body?.comment ? body.comment.toString().trim() : "";

    if (!reviewerMobile) {
      return c.json(
        { success: false, message: "reviewerMobile is required." },
        400
      );
    }

    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return c.json(
        { success: false, message: "rating must be a whole number between 1 and 5." },
        400
      );
    }

    const bookingObjId = new ObjectId(bookingId);

    const result = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const bookingsCol = db.collection("rental-bookings");
      const booking = await bookingsCol.findOne({ _id: bookingObjId });

      if (!booking) {
        return { error: "Booking not found.", status: 404 };
      }

      if (booking.status !== "COMPLETED") {
        return {
          error: "Ratings can only be submitted after the rental is COMPLETED.",
          status: 400,
        };
      }

      const ownerMobile = booking.ownerMobile?.toString().trim();
      const renterMobile = booking.renterMobile?.toString().trim();

      let ratingField = null;
      if (reviewerMobile === ownerMobile) {
        ratingField = "ratings.ownerToRenter";
      } else if (reviewerMobile === renterMobile) {
        ratingField = "ratings.renterToOwner";
      } else {
        return {
          error: "You are not authorized to rate this booking.",
          status: 403,
        };
      }

      const existingRatings = booking.ratings || {};
      const key = ratingField.split(".")[1]; // "ownerToRenter" or "renterToOwner"
      if (existingRatings[key]) {
        return {
          error: "You have already submitted a rating for this booking.",
          status: 400,
        };
      }

      const now = new Date().toISOString();
      const ratingEntry = {
        stars: rating,
        comment,
        ratedAt: now,
      };

      await bookingsCol.updateOne(
        { _id: bookingObjId },
        {
          $set: {
            [ratingField]: ratingEntry,
            updatedAt: now,
          },
        }
      );

      return { key, ratingEntry };
    });

    if (result.error) {
      return c.json({ success: false, message: result.error }, result.status);
    }

    return c.json(
      {
        success: true,
        message: "Rating submitted successfully.",
        data: {
          bookingId,
          type: result.key,
          rating: result.ratingEntry,
        },
      },
      200
    );
  } catch (error) {
    console.error("❌ Rate Rental Booking Error:", error);
    return c.json(
      {
        success: false,
        message: "Failed to submit rating.",
        error: error.message,
      },
      500
    );
  }
};