import Razorpay from "razorpay";
import { withDatabase } from "../utils/config.js";
import { notifyUserByMobile } from "../utils/fcmHelper.js";

const MONGODB_URI = process.env.MONGODB_URI;

const getRazorpayClient = () => {
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
};

const issueFullRefund = async (booking) => {
  const razorpay = getRazorpayClient();
  const refundAmountPaise = Math.round(Number(booking.totalAmount) * 100);

  return await razorpay.payments.refund(booking.razorpayPaymentId, {
    amount: refundAmountPaise,
    speed: "normal",
    notes: {
      bookingId: booking._id.toString(),
      reason: "Owner did not respond within 1-hour window",
    },
  });
};

export const processDailyWarrantyExpiryJob = async (db, job) => {
  const devicesCollection = db.collection("devices");
  const jobsQueue = db.collection("jobs_queue");

  try {
    const now = new Date();
    const todayMidnight = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    );

    const TARGET_MILESTONES = [30, 15, 7, 3, 1, 0];

    // Query filters out devices where user opted out (notificationsEnabled === false)
    // Devices with true or undefined/null (legacy data) will continue to be notified
    const devices = await devicesCollection
      .find({
        warranty: { $exists: true, $nin: [null, "", "N/A"] },
        notificationsEnabled: { $ne: false },
      })
      .toArray();

    let sentCount = 0;

    for (const device of devices) {
      const userMobile = device.addedByUserMobile || device.userMobile;
      if (!userMobile) continue;

      const expiryDate = new Date(device.warranty);
      if (isNaN(expiryDate.getTime())) continue;

      const expiryMidnight = new Date(
        Date.UTC(
          expiryDate.getUTCFullYear(),
          expiryDate.getUTCMonth(),
          expiryDate.getUTCDate()
        )
      );

      const diffTime = expiryMidnight.getTime() - todayMidnight.getTime();
      const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

      if (diffDays < 0 || diffDays > 30) continue;

      if (TARGET_MILESTONES.includes(diffDays)) {
        const alreadyNotified =
          Array.isArray(device.notifiedMilestones) &&
          device.notifiedMilestones.includes(diffDays);

        if (!alreadyNotified) {
          const deviceName = `${device.brand ? device.brand + " " : ""}${
            device.product || "Device"
          }`.trim();

          const title =
            diffDays === 0
              ? `Warranty Expires Today! ⚠️`
              : `Warranty Expiring in ${diffDays} Days! ⚠️`;

          const body =
            diffDays === 0
              ? `Your ${deviceName} warranty expires today. Tap to check details.`
              : `Your ${deviceName} warranty expires in ${diffDays} days. Tap to check details.`;

          await notifyUserByMobile(userMobile.toString().trim(), {
            title,
            body,
            data: {
              type: "WARRANTY_EXPIRY",
              deviceId: String(device.deviceId || device._id),
              daysRemaining: String(diffDays),
            },
          }).catch((err) =>
            console.error(
              `⚠️ [FCM Failed] User ${userMobile}:`,
              err.message
            )
          );

          await devicesCollection.updateOne(
            { _id: device._id },
            {
              $addToSet: { notifiedMilestones: diffDays },
              $set: { updatedAt: new Date() },
            }
          );

          sentCount++;
        }
      }
    }

    console.log(
      `[WARRANTY JOB] Scan completed. Candidate devices: ${devices.length} | Dispatched: ${sentCount}`
    );

    // Reschedule for next 24-hour cycle
    await jobsQueue.updateOne(
      { _id: job._id },
      {
        $set: {
          status: "pending",
          runAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          lastRunAt: new Date(),
          lockedAt: null,
          lastError: null,
        },
      }
    );
  } catch (error) {
    console.error("❌ [WARRANTY JOB] Execution error:", error.message);

    // Unlock and retry after a 5-minute backoff
    await jobsQueue.updateOne(
      { _id: job._id },
      {
        $set: {
          status: "pending",
          runAt: new Date(Date.now() + 5 * 60 * 1000),
          lockedAt: null,
          lastError: error.message,
        },
      }
    );
  }
};

export const processRentalTimeoutJob = async (db, job) => {
  const bookingsCol = db.collection("rental-bookings");
  const jobsQueue = db.collection("jobs_queue");
  const attempts = (job.attempts || 0) + 1;

  try {
    const booking = await bookingsCol.findOne({ _id: job.bookingId });

    // If booking doesn't exist or owner already responded, close the ticket
    if (!booking || booking.status !== "AWAITING_OWNER") {
      await jobsQueue.updateOne(
        { _id: job._id },
        {
          $set: {
            status: "completed",
            lastRunAt: new Date(),
            lockedAt: null,
            lastError: null,
            attempts,
          },
        }
      );
      return;
    }

    // Issue full Razorpay refund to renter
    const refund = await issueFullRefund(booking);
    const now = new Date();

    await bookingsCol.updateOne(
      { _id: booking._id, status: "AWAITING_OWNER" },
      {
        $set: {
          status: "EXPIRED_REFUNDED",
          razorpayRefundId: refund.id,
          refundedAt: now.toISOString(),
          updatedAt: now.toISOString(),
        },
      }
    );

    await jobsQueue.updateOne(
      { _id: job._id },
      {
        $set: {
          status: "completed",
          lastRunAt: now,
          lockedAt: null,
          lastError: null,
          attempts,
        },
      }
    );

    // Optional push notification to renter
    if (booking.renterMobile) {
      await notifyUserByMobile(booking.renterMobile.toString().trim(), {
        title: "Rental Request Expired",
        body: `Owner did not respond in time for ${
          booking.productTitle || "your rental"
        }. A full refund of ₹${booking.totalAmount} has been initiated.`,
        data: {
          type: "RENTAL_EXPIRED_REFUNDED",
          bookingId: String(booking._id),
          refundId: String(refund.id),
        },
      }).catch((err) =>
        console.error(
          `⚠️ [FCM Failed] Renter ${booking.renterMobile}:`,
          err.message
        )
      );
    }

    console.log(
      `✅ [RENTAL REFUND JOB] Auto-refunded booking ${booking._id} | Refund: ${refund.id}`
    );
  } catch (error) {
    console.error(
      `❌ [RENTAL REFUND JOB] Error for job ${job._id}:`,
      error.message
    );

    // Retry after 5 minutes up to 5 attempts, then mark failed
    const reachedMaxAttempts = attempts >= 5;
    await jobsQueue.updateOne(
      { _id: job._id },
      {
        $set: {
          status: reachedMaxAttempts ? "failed" : "pending",
          runAt: new Date(Date.now() + 5 * 60 * 1000),
          lastRunAt: new Date(),
          lockedAt: null,
          lastError: error.message,
          attempts,
        },
      }
    );
  }
};

export const startQueueRunner = () => {
  console.log("🚀 Zhini Queue Runner initialized (Polling every 30s)");

  setInterval(async () => {
    try {
      const now = new Date();
      if (!MONGODB_URI) return;

      await withDatabase(MONGODB_URI, async (db) => {
        const result = await db.collection("jobs_queue").findOneAndUpdate(
          {
            status: "pending",
            runAt: { $lte: now },
          },
          {
            $set: { status: "processing", lockedAt: now },
          },
          {
            returnDocument: "after",
          }
        );

        const activeJob = result?.value !== undefined ? result.value : result;
        if (!activeJob) return;

        if (activeJob.taskType === "DAILY_WARRANTY_EXPIRY_CHECK") {
          await processDailyWarrantyExpiryJob(db, activeJob);
        } else if (activeJob.taskType === "RENTAL_OWNER_TIMEOUT") {
          await processRentalTimeoutJob(db, activeJob);
        }
      });
    } catch (error) {
      console.error("❌ Queue Runner Loop Error:", error.message);
    }
  }, 30000);
};