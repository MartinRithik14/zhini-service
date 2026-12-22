import { withDatabase } from '../utils/config.js';
import { ObjectId } from "mongodb";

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
      hourlyRate,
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
              title: 1,
              description: { $ifNull: ["$description", ""] },
              category: 1,
              condition: 1,
              size: 1,
              weightKg: 1,
              dailyRate: 1,
              hourlyRate: 1,
              depositAmount: 1,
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