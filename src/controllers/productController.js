import { withDatabase } from '../utils/config.js';
import { ObjectId } from "mongodb";
import { GoogleGenAI } from "@google/genai";
import { uploadToR2 } from "../services/r2.service.js";
import { verifyFirebaseToken } from '../utils/firebase.js';
import { getOrCreateAppFeedbackBoard, createAppFeedbackCard } from "../services/wekan.js";
import crypto from 'crypto';



const mongoUri = process.env.MONGODB_URI;

export const getTemplate = async (c) => {
  try {
    // Extract the dynamic id from the URL parameters
    const id = c.req.param('id');

    if (!id) {
      return c.json({ error: "Template ID param is required!" }, 400);
    }

    return await withDatabase(mongoUri, async (db) => {
      const template = await db.collection("templates").findOne({ id });

      if (!template) {
        return c.json({ error: `Template '${id}' not found!` }, 404);
      }

      return c.json(template);
    });

  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
};

let cachedBanners = null;
let lastFetchedAt = 0;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes cache

export const getBanners = async (c) => {
  try {
    const now = Date.now();

    // 1. Return cached list if fetched within the last 5 minutes
    if (cachedBanners && now - lastFetchedAt < CACHE_TTL_MS) {
      return c.json({
        success: true,
        banners: cachedBanners,
      }, 200);
    }

    // 2. Fetch the live raw JSON directly from your public GitHub repo
    const GITHUB_BANNERS_URL =
      process.env.GITHUB_BANNERS_RAW_URL ||
      "https://raw.githubusercontent.com/zhini-co-in/zhini-web/main/assets/banners.json";

    const response = await fetch(GITHUB_BANNERS_URL, {
      headers: {
        "User-Agent": "Zhini-Backend-Service",
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch from GitHub: ${response.statusText}`);
    }

    const data = await response.json();

    // 3. Filter only active banners (if isActive is defined)
    const activeBanners = Array.isArray(data)
      ? data.filter((b) => b && b.isActive !== false)
      : [];

    // Save to cache
    cachedBanners = activeBanners;
    lastFetchedAt = now;

    return c.json({
      success: true,
      banners: activeBanners,
    }, 200);

  } catch (error) {
    console.error("❌ Banner fetch error:", error.message);

    // If GitHub has a temporary glitch, return stale cache or empty list
    return c.json({
      success: true,
      banners: cachedBanners || [],
    }, 200);
  }
};



export const syncUserSession = async (c) => {
  try {
    const incomingSecurityToken =
      c.req.header("x-auth-token") ||
      c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
    const headerDeviceId = c.req.header("x-device-id");

    const body = await c.req.json().catch(() => ({}));
    const rawMobile = body.mobile || body.UserInfo?.phoneNo || body.phoneNo;
    const incomingDevice = body.PlatformInfo?.devices?.[0] || body.PlatformInfo?.device || body.device;
    const deviceId = headerDeviceId || incomingDevice?.deviceId || body.deviceId;

    if (!incomingSecurityToken) {
      return c.json({ success: false, error: "Unauthorized: Missing security token" }, 401);
    }
    if (!rawMobile) {
      return c.json({ success: false, message: "Missing required field: mobile is required." }, 400);
    }
    if (!deviceId) {
      return c.json({ success: false, message: "Device ID is required." }, 400);
    }

    // Verify the refreshed Firebase token
    try {
      await verifyFirebaseToken(incomingSecurityToken);
    } catch (authError) {
      return c.json({
        success: false,
        error: "Unauthorized: Invalid or expired Firebase security token.",
        details: authError.message
      }, 401);
    }

    const cleanMobile = rawMobile.toString().trim();
    const numMobile = Number(cleanMobile);
    const now = new Date().toISOString();

    return await withDatabase(process.env.MONGODB_URI, async (db) => {
      const usersCol = db.collection("users");

      const existingUser = await usersCol.findOne({
        $or: [
          { mobile: cleanMobile },
          { mobile: isNaN(numMobile) ? cleanMobile : numMobile },
          { "UserInfo.phoneNo": cleanMobile }
        ]
      });

      if (!existingUser) {
        return c.json({ success: false, message: "User profile not found. Please create home/register first." }, 404);
      }

      let currentDevicesList =
        existingUser["PlatformInfo.devices"] ||
        existingUser.PlatformInfo?.devices ||
        [];

      let deviceFound = false;

      currentDevicesList = currentDevicesList.map((d) => {
        if (d.deviceId === deviceId) {
          deviceFound = true;
          return {
            ...d,
            os: incomingDevice?.os || body.os || d.os || "Unknown",
            version: incomingDevice?.version || body.version || d.version || "Unknown",
            authToken: incomingSecurityToken,
            fcmToken: incomingDevice?.fcmToken || body.fcmToken || d.fcmToken || null,
            lastUsedAt: now,
            isLastLoggedIn: true
          };
        }
        return {
          ...d,
          isLastLoggedIn: false
        };
      });

      if (!deviceFound) {
        currentDevicesList.push({
          deviceId: deviceId,
          os: incomingDevice?.os || body.os || "Unknown",
          version: incomingDevice?.version || body.version || "Unknown",
          authToken: incomingSecurityToken,
          fcmToken: incomingDevice?.fcmToken || body.fcmToken || null,
          lastUsedAt: now,
          isLastLoggedIn: true
        });
      }

      await usersCol.updateOne(
        { _id: existingUser._id },
        {
          $set: {
            "PlatformInfo.devices": currentDevicesList,
            updatedAt: now
          }
        }
      );

      return c.json({
        success: true,
        message: "Session token updated successfully."
      }, 200);
    });

  } catch (err) {
    console.error("❌ Sync User Session Error:", err);
    return c.json({ success: false, error: "Internal Server Error", details: err.message }, 500);
  }
};



export const createHome = async (c) => {
  try {
    // 1. Capture transit security headers
    const incomingSecurityToken =
      c.req.header("x-auth-token") ||
      c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
    const headerDeviceId = c.req.header("x-device-id");

    const contentType = (c.req.header("content-type") || "").toLowerCase();
    let body = {};

    if (
      contentType.includes("multipart/form-data") ||
      contentType.includes("application/x-www-form-urlencoded")
    ) {
      body = await c.req.parseBody();
    } else if (contentType.includes("application/json")) {
      body = await c.req.json().catch(() => ({}));
    } else {
      // Fallback if Postman/mobile sent a raw JSON body without setting Content-Type
      const rawText = await c.req.text().catch(() => "");
      if (rawText) {
        try {
          body = JSON.parse(rawText);
        } catch {
          body = {};
        }
      }
    }

    // Safely parse JSON strings if sent alongside files via multipart/form-data
    const parseIfJson = (val) => {
      if (typeof val === "string") {
        try {
          return JSON.parse(val);
        } catch {
          return val;
        }
      }
      return val;
    };

    const {
      name,
      mobile,
      address,
      pincode,
      homeName,
      latitude,
      longitude,
      lat,
      lng,
      addressProof,
      aadhaarProof
    } = body;

    const location = parseIfJson(body.location);
    const UserInfo = parseIfJson(body.UserInfo);
    const PlatformInfo = parseIfJson(body.PlatformInfo);
    const AppInfo = parseIfJson(body.AppInfo);

    const rawMobile = mobile || UserInfo?.phoneNo || UserInfo?.mobile;
    const incomingDevice = PlatformInfo?.devices?.[0] || PlatformInfo?.device;
    const deviceId = headerDeviceId || incomingDevice?.deviceId;

    // 2. Input Validations
    if (!incomingSecurityToken) {
      return c.json({ success: false, error: "Unauthorized: No security token provided in headers" }, 401);
    }
    if (!rawMobile) {
      return c.json({ success: false, message: "Missing required field: mobile is required." }, 400);
    }
    if (!deviceId) {
      return c.json({ success: false, message: "Device ID is required for session tracking." }, 400);
    }

    // 3. Verify Firebase Auth Token
    let decodedToken;
    try {
      decodedToken = await verifyFirebaseToken(incomingSecurityToken);
    } catch (authError) {
      return c.json({
        success: false,
        error: "Unauthorized: Invalid or expired Firebase security token.",
        details: authError.message
      }, 401);
    }

    const cleanMobile = rawMobile.toString().trim();
    const cleanUserName = (name || UserInfo?.name || decodedToken.name || "Guest").toString().trim();
    const cleanHomeName = (homeName || "Default Home").toString().trim();
    const cleanAddress = (address || "").toString().trim();
    const cleanPincode = (pincode || "").toString().trim();
    const numMobile = Number(cleanMobile);

    // Optional Proof Uploads (Address Proof & Aadhaar Proof) to R2
    const addressProofUploadTask =
      addressProof && typeof addressProof !== "string" && addressProof.name
        ? uploadToR2(addressProof, { folder: `user-proofs/${cleanMobile}` })
        : Promise.resolve(null);

    const aadhaarProofUploadTask =
      aadhaarProof && typeof aadhaarProof !== "string" && aadhaarProof.name
        ? uploadToR2(aadhaarProof, { folder: `user-proofs/${cleanMobile}` })
        : Promise.resolve(null);

    const [uploadedAddressProofUrl, uploadedAadhaarProofUrl] = await Promise.all([
      addressProofUploadTask,
      aadhaarProofUploadTask
    ]);

    // Coordinate Parsing (GeoJSON standard: [longitude, latitude])
    const rawLatitude = latitude ?? lat ?? location?.coordinates?.[1] ?? location?.lat;
    const rawLongitude = longitude ?? lng ?? location?.coordinates?.[0] ?? location?.lng;

    const parsedLat = rawLatitude !== undefined && rawLatitude !== null ? parseFloat(rawLatitude) : null;
    const parsedLng = rawLongitude !== undefined && rawLongitude !== null ? parseFloat(rawLongitude) : null;

    const hasValidCoords =
      parsedLat !== null && !isNaN(parsedLat) &&
      parsedLng !== null && !isNaN(parsedLng);

    const locationData = hasValidCoords
      ? {
        type: "Point",
        coordinates: [parsedLng, parsedLat]
      }
      : null;

    const result = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const usersCol = db.collection("users");
      const homesCol = db.collection("homes");

      const now = new Date().toISOString();

      // 4. Find existing user
      let userDoc = await usersCol.findOne({
        $or: [
          { mobile: cleanMobile },
          { mobile: isNaN(numMobile) ? cleanMobile : numMobile },
          { "UserInfo.phoneNo": cleanMobile }
        ]
      });

      // 5. Multi-Device Session Management (PlatformInfo.devices)
      let currentDevicesList =
        userDoc?.["PlatformInfo.devices"] ||
        userDoc?.PlatformInfo?.devices ||
        [];

      let deviceFound = false;

      currentDevicesList = currentDevicesList.map((d) => {
        if (d.deviceId === deviceId) {
          deviceFound = true;
          return {
            ...d,
            os: incomingDevice?.os || d.os || "Unknown",
            version: incomingDevice?.version || d.version || "Unknown",
            authToken: incomingSecurityToken,
            fcmToken: incomingDevice?.fcmToken || d.fcmToken || UserInfo?.fcmToken || null,
            lastUsedAt: now,
            isLastLoggedIn: true
          };
        }
        return {
          ...d,
          isLastLoggedIn: false
        };
      });

      if (!deviceFound) {
        currentDevicesList.push({
          deviceId: deviceId,
          os: incomingDevice?.os || "Unknown",
          version: incomingDevice?.version || "Unknown",
          authToken: incomingSecurityToken,
          fcmToken: incomingDevice?.fcmToken || UserInfo?.fcmToken || null,
          lastUsedAt: now,
          isLastLoggedIn: true
        });
      }

      // 6. Build User Update / Upsert Payload
      const setFields = {
        name: cleanUserName,
        mobile: cleanMobile,
        updatedAt: now,
        "PlatformInfo.devices": currentDevicesList,
        "UserInfo.name": cleanUserName,
        "UserInfo.phoneNo": cleanMobile,
        "UserInfo.role": userDoc?.["UserInfo.role"] || userDoc?.UserInfo?.role || UserInfo?.role || "user"
      };

      // Attach uploaded proof URLs only if newly provided
      if (uploadedAddressProofUrl) {
        setFields.addressProofUrl = uploadedAddressProofUrl;
      }
      if (uploadedAadhaarProofUrl) {
        setFields.aadhaarProofUrl = uploadedAadhaarProofUrl;
      }

      // Check combined proof count (newly uploaded + already saved) to toggle isVerified
      const finalAddressProofUrl = uploadedAddressProofUrl || userDoc?.addressProofUrl || null;
      const finalAadhaarProofUrl = uploadedAadhaarProofUrl || userDoc?.aadhaarProofUrl || null;
      const isVerified = Boolean(finalAddressProofUrl && finalAadhaarProofUrl);
      setFields.isVerified = isVerified;

      if (AppInfo) {
        setFields.AppInfo = AppInfo;
      }

      const user = await usersCol.findOneAndUpdate(
        {
          $or: [
            { mobile: cleanMobile },
            { mobile: isNaN(numMobile) ? cleanMobile : numMobile }
          ]
        },
        {
          $set: setFields,
          $setOnInsert: {
            createdAt: now
          }
        },
        { upsert: true, returnDocument: "after" }
      );

      const userId = user._id;

      // 7. Check for duplicate home
      let existingHome = null;
      if (cleanAddress) {
        existingHome = await homesCol.findOne({
          ownerId: userId,
          address: cleanAddress,
          homeName: cleanHomeName
        });
      }

      if (existingHome) {
        // If existing home is missing coordinates but mobile provided them now, update the record
        if (hasValidCoords && (!existingHome.location || !existingHome.latitude)) {
          await homesCol.updateOne(
            { _id: existingHome._id },
            {
              $set: {
                location: locationData,
                latitude: parsedLat,
                longitude: parsedLng,
                updatedAt: now
              }
            }
          );
        }
        return { homeId: existingHome._id.toString(), reused: true, userId, isVerified };
      }

      // 8. Create Home with Coordinates
      const homeInsert = await homesCol.insertOne({
        ownerId: userId,
        homeName: cleanHomeName,
        address: cleanAddress,
        pincode: cleanPincode,
        location: locationData,
        latitude: hasValidCoords ? parsedLat : null,
        longitude: hasValidCoords ? parsedLng : null,
        members: [userId],
        memberIds: [userId],
        createdAt: now,
        updatedAt: now
      });

      return { homeId: homeInsert.insertedId.toString(), reused: false, userId, isVerified };
    });

    return c.json({
      success: true,
      message: result.reused ? "Existing home reused." : "Home created successfully.",
      data: {
        homeId: result.homeId,
        userId: result.userId,
        isVerified: result.isVerified
      }
    }, result.reused ? 200 : 201);

  } catch (error) {
    console.error("❌ Create Home Controller Error:", error);
    return c.json({ success: false, message: "Internal Server Error", error: error.message }, 500);
  }
};


export const updateEntity = async (c) => {
  try {
    // 🛡️ 1. Enforce authenticated session context
    const currentUser = c.get("user");
    if (!currentUser) {
      return c.json({ success: false, message: "Unauthorized: Active session required." }, 401);
    }
    const currentUserId = currentUser._id;

    // 🛡️ Safe body parsing based on Content-Type header
    const contentType = c.req.header("content-type") || "";
    let body = {};

    if (contentType.includes("application/json")) {
      body = await c.req.json().catch(() => ({}));
    } else if (
      contentType.includes("multipart/form-data") ||
      contentType.includes("application/x-www-form-urlencoded")
    ) {
      body = await c.req.parseBody({ all: true }).catch(() => ({}));
    } else {
      body = await c.req.json().catch(async () => await c.req.parseBody({ all: true }).catch(() => ({})));
    }

    const {
      homeId,
      homeName,
      address,
      pincode,
      latitude,
      longitude,
      lat,
      lng,
      location,
      name,
      mobile,
      roomId,
      roomName,
      deviceId,
      product,
      brand,
      warranty,
      notificationsEnabled,
      modelNumber,
      serialNumber,
      purchasedShopName,
      shopWarranty
    } = body;

    // 2. Validate mandatory root anchor
    if (!homeId) {
      return c.json({
        success: false,
        message: "Missing required field: homeId is required to update details."
      }, 400);
    }

    if (!ObjectId.isValid(homeId)) {
      return c.json({
        success: false,
        message: "Invalid homeId format provided."
      }, 400);
    }

    const cleanHomeIdStr = homeId.toString().trim();
    const targetHomeId = new ObjectId(cleanHomeIdStr);

    const result = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const homesCol = db.collection("homes");
      const usersCol = db.collection("users");
      const roomsCol = db.collection("rooms");
      const devicesCol = db.collection("devices");

      // 3. Verify Home exists AND ensure current user is an owner or member
      const homeDoc = await homesCol.findOne({
        _id: targetHomeId,
        $or: [
          { ownerId: currentUserId },
          { members: currentUserId },
          { memberIds: currentUserId }
        ]
      });

      if (!homeDoc) {
        throw new Error("HOME_FORBIDDEN_OR_NOT_FOUND");
      }

      const updatedSummary = {
        homeUpdated: false,
        userUpdated: false,
        roomUpdated: false,
        roomCreated: false,
        createdRoomId: null,
        deviceUpdated: false
      };

      const now = new Date().toISOString();

      // 4. Update Home Details (including Latitude & Longitude)
      const rawLatitude = latitude ?? lat ?? location?.coordinates?.[1] ?? location?.lat;
      const rawLongitude = longitude ?? lng ?? location?.coordinates?.[0] ?? location?.lng;

      const hasCoordUpdate = rawLatitude !== undefined || rawLongitude !== undefined;

      if (
        homeName !== undefined ||
        address !== undefined ||
        pincode !== undefined ||
        hasCoordUpdate
      ) {
        const homeUpdates = { updatedAt: now };

        if (homeName !== undefined) homeUpdates.homeName = homeName.toString().trim();
        if (address !== undefined) homeUpdates.address = address.toString().trim();
        if (pincode !== undefined) homeUpdates.pincode = pincode.toString().trim();

        if (hasCoordUpdate) {
          const parsedLat = rawLatitude !== null && rawLatitude !== undefined ? parseFloat(rawLatitude) : null;
          const parsedLng = rawLongitude !== null && rawLongitude !== undefined ? parseFloat(rawLongitude) : null;

          if (parsedLat !== null && !isNaN(parsedLat) && parsedLng !== null && !isNaN(parsedLng)) {
            homeUpdates.location = {
              type: "Point",
              coordinates: [parsedLng, parsedLat]
            };
            homeUpdates.latitude = parsedLat;
            homeUpdates.longitude = parsedLng;
          }
        }

        const homeRes = await homesCol.updateOne(
          { _id: targetHomeId },
          { $set: homeUpdates }
        );
        updatedSummary.homeUpdated = homeRes.modifiedCount > 0;
      }

      // 5. Update User Profile Details (for the authenticated user)
      if (name !== undefined || mobile !== undefined) {
        const userUpdates = { updatedAt: now };

        if (name !== undefined) {
          const cleanName = name.toString().trim();
          userUpdates.name = cleanName;
          userUpdates["UserInfo.name"] = cleanName;
        }

        if (mobile !== undefined) {
          const cleanMobile = mobile.toString().trim();
          userUpdates.mobile = cleanMobile;
          userUpdates["UserInfo.phoneNo"] = cleanMobile;
        }

        const userQuery = ObjectId.isValid(currentUserId)
          ? { _id: new ObjectId(currentUserId) }
          : { _id: currentUserId };

        const userRes = await usersCol.updateOne(
          userQuery,
          { $set: userUpdates }
        );
        updatedSummary.userUpdated = userRes.modifiedCount > 0;
      }

      // 6. Room Management: Update existing OR Add new Room
      if (roomName) {
        const cleanRoomName = roomName.toString().trim();
        let existingRoom = null;

        if (roomId && ObjectId.isValid(roomId)) {
          existingRoom = await roomsCol.findOne({
            _id: new ObjectId(roomId.toString().trim()),
            $or: [{ homeId: targetHomeId }, { homeId: cleanHomeIdStr }]
          });
        } else {
          const escapedName = cleanRoomName.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
          existingRoom = await roomsCol.findOne({
            $or: [{ homeId: targetHomeId }, { homeId: cleanHomeIdStr }],
            roomName: { $regex: new RegExp(`^${escapedName}$`, "i") }
          });
        }

        if (existingRoom) {
          const roomRes = await roomsCol.updateOne(
            { _id: existingRoom._id },
            { $set: { roomName: cleanRoomName, updatedAt: now } }
          );
          updatedSummary.roomUpdated = roomRes.modifiedCount > 0;
        } else {
          const insertRoomRes = await roomsCol.insertOne({
            homeId: targetHomeId,
            roomName: cleanRoomName,
            createdAt: now,
            updatedAt: now
          });
          updatedSummary.roomCreated = true;
          updatedSummary.createdRoomId = insertRoomRes.insertedId.toString();
        }
      }

      // 7. Update Device Details
      if (
        deviceId &&
        (product !== undefined ||
          brand !== undefined ||
          warranty !== undefined ||
          notificationsEnabled !== undefined ||
          modelNumber !== undefined ||
          serialNumber !== undefined ||
          purchasedShopName !== undefined ||
          shopWarranty !== undefined)
      ) {
        const deviceUpdates = { updatedAt: now };
        if (product !== undefined) deviceUpdates.product = product ? product.toString().trim() : null;
        if (brand !== undefined) deviceUpdates.brand = brand ? brand.toString().trim() : null;

        if (warranty !== undefined) {
          deviceUpdates.warranty = warranty;
          deviceUpdates.notifiedMilestones = [];
        }

        if (notificationsEnabled !== undefined) {
          deviceUpdates.notificationsEnabled =
            typeof notificationsEnabled === "boolean"
              ? notificationsEnabled
              : String(notificationsEnabled).trim().toLowerCase() === "true";
        }

        if (modelNumber !== undefined) {
          deviceUpdates.modelNumber = modelNumber ? modelNumber.toString().trim() : null;
        }
        if (serialNumber !== undefined) {
          deviceUpdates.serialNumber = serialNumber ? serialNumber.toString().trim() : null;
        }
        if (purchasedShopName !== undefined) {
          deviceUpdates.purchasedShopName = purchasedShopName ? purchasedShopName.toString().trim() : null;
        }
        if (shopWarranty !== undefined) {
          deviceUpdates.shopWarranty = shopWarranty ? shopWarranty.toString().trim() : null;
        }

        const cleanDeviceIdStr = deviceId.toString().trim();

        const deviceFilter = {
          $and: [
            {
              $or: [
                { deviceId: cleanDeviceIdStr },
                ...(ObjectId.isValid(cleanDeviceIdStr) ? [{ _id: new ObjectId(cleanDeviceIdStr) }] : [])
              ]
            },
            {
              $or: [
                { homeId: targetHomeId },
                { homeId: cleanHomeIdStr }
              ]
            }
          ]
        };

        const deviceRes = await devicesCol.updateOne(
          deviceFilter,
          { $set: deviceUpdates }
        );
        updatedSummary.deviceUpdated = deviceRes.modifiedCount > 0;
      }

      return updatedSummary;
    });

    return c.json({
      success: true,
      message: "Entities updated successfully across collections.",
      data: result
    }, 200);

  } catch (error) {
    console.error("❌ Update Entity Controller Error:", error);

    if (error.message === "HOME_FORBIDDEN_OR_NOT_FOUND") {
      return c.json({
        success: false,
        message: "Home record not found or you do not have permission to modify it."
      }, 403);
    }

    return c.json({ success: false, message: "Internal Server Error", error: error.message }, 500);
  }
};


export const createProductSubmission = async (c) => {
  try {
    // 1. Get authenticated user resolved from requireAuth middleware
    const currentUser = c.get("user");
    const userId = currentUser._id;
    const cleanMobile = currentUser.mobile || currentUser?.UserInfo?.phoneNo;

    // 2. Parse multipart/form-data request
    const body = await c.req.parseBody({ all: true });
    const {
      homeId,
      roomName,
      modelNumber,
      serialNumber,
      purchasedShopName,
      shopWarranty,
      product,
      brand,
      warranty,
      notificationsEnabled
    } = body;

    // Primary file inputs: product image and warranty document
    const productFile = body.file || body.productImage;
    const warrantyFile = body.warrantyFile || body.warrantyImage;

    // 📁 Catch-all for "others": checks standard keys first, plus any other arbitrary file sent in body
    const primaryFileKeys = new Set(["file", "productImage", "warrantyFile", "warrantyImage"]);
    const otherFiles = [];

    for (const [key, val] of Object.entries(body)) {
      if (primaryFileKeys.has(key)) continue;

      const items = Array.isArray(val) ? val : [val];
      for (const item of items) {
        if (item && typeof item !== "string" && item.name) {
          otherFiles.push(item);
        }
      }
    }

    // Parse notification toggle preference (defaults to true if not passed)
    const isNotificationsEnabled =
      notificationsEnabled !== undefined
        ? String(notificationsEnabled).toLowerCase() !== "false"
        : true;

    // 3. Validation
    if (!homeId || !product || !brand) {
      return c.json({
        success: false,
        message: "Missing required fields: homeId, product, and brand are mandatory."
      }, 400);
    }

    if (!ObjectId.isValid(homeId)) {
      return c.json({
        success: false,
        message: "Invalid homeId format provided."
      }, 400);
    }

    const cleanHomeId = homeId.toString().trim();
    const targetHomeId = new ObjectId(cleanHomeId);
    const targetRoomName = (roomName || "Default Room").toString().trim();

    // 4. Handle Cloudflare R2 Uploads (in parallel)
    const productUploadTask =
      productFile && typeof productFile !== "string" && productFile.name
        ? uploadToR2(productFile, { homeId: cleanHomeId, folder: "product-images" })
        : Promise.resolve(null);

    const warrantyUploadTask =
      warrantyFile && typeof warrantyFile !== "string" && warrantyFile.name
        ? uploadToR2(warrantyFile, { homeId: cleanHomeId, folder: "warranty-images" })
        : Promise.resolve(null);

    const othersUploadTask =
      otherFiles.length > 0
        ? Promise.all(
          otherFiles.map((f) =>
            uploadToR2(f, { homeId: cleanHomeId, folder: "others" })
          )
        )
        : Promise.resolve([]);

    const [imageUrl, warrantyUrl, otherUrls] = await Promise.all([
      productUploadTask,
      warrantyUploadTask,
      othersUploadTask
    ]);

    // 5. Database Operations
    const result = await withDatabase(mongoUri, async (db) => {
      const homesCol = db.collection("homes");
      const roomsCol = db.collection("rooms");
      const devicesCol = db.collection("devices");

      const now = new Date().toISOString();

      // STEP A: Verify Home Exists
      const existingHome = await homesCol.findOne({ _id: targetHomeId });
      if (!existingHome) {
        throw new Error("HOME_NOT_FOUND");
      }

      // Ensure user is in home's member list
      await homesCol.updateOne(
        { _id: targetHomeId },
        {
          $addToSet: { members: userId, memberIds: userId },
          $set: { updatedAt: now }
        }
      );

      // STEP B: Find or Create Room on Demand
      const escapedRoomName = targetRoomName.replace(/[-[\]{}()*+?.,\\^$\vert{}#\s]/g, "\\$&");
      let room = await roomsCol.findOne({
        $or: [
          { homeId: targetHomeId },
          { homeId: targetHomeId.toString() }
        ],
        roomName: { $regex: new RegExp(`^${escapedRoomName}$`, "i") }
      });

      if (!room) {
        const newRoomResult = await roomsCol.insertOne({
          homeId: targetHomeId,
          roomName: targetRoomName,
          createdAt: now,
          updatedAt: now
        });
        room = { _id: newRoomResult.insertedId, roomName: targetRoomName };
      }

      // STEP C: Create Device Record
      const newDeviceId = `DEV-${Date.now()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

      const newDevice = {
        deviceId: newDeviceId,
        homeId: targetHomeId,
        roomId: room._id,
        product: product.toString().trim(),
        brand: brand.toString().trim(),
        serialNumber: serialNumber ? serialNumber.toString().trim() : null,
        modelNumber: modelNumber ? modelNumber.toString().trim() : null,
        purchasedShopName: purchasedShopName ? purchasedShopName.toString().trim() : null,
        shopWarranty: shopWarranty ? shopWarranty.toString().trim() : null,
        warranty: warranty || null,
        notifiedMilestones: [], // 🔔 Initialized empty for warranty runner
        notificationsEnabled: isNotificationsEnabled, // 🔔 Boolean notification preference
        imageUrl: imageUrl,
        warrantyUrl: warrantyUrl, // 📄 Saved warranty document / image link
        otherUrls: otherUrls, // 📁 Array of URLs uploaded to "others" folder
        addedByUserId: userId,
        addedByUserMobile: cleanMobile,
        createdAt: now,
        updatedAt: now
      };

      const deviceInsertResult = await devicesCol.insertOne(newDevice);

      return {
        deviceId: newDeviceId,
        deviceDbId: deviceInsertResult.insertedId,
        homeId: targetHomeId,
        roomId: room._id,
        roomName: room.roomName,
        userId: userId,
        notificationsEnabled: isNotificationsEnabled,
        imageUrl: imageUrl,
        warrantyUrl: warrantyUrl,
        otherUrls: otherUrls
      };
    });

    return c.json({
      success: true,
      message: "Device registered successfully.",
      data: result
    }, 200);

  } catch (error) {
    console.error("❌ Product Submission Controller Error:", error);

    if (error.message === "HOME_NOT_FOUND") {
      return c.json({ success: false, message: "No home record found with the provided homeId." }, 404);
    }

    return c.json({ success: false, message: "Internal Server Error", error: error.message }, 500);
  }
};

// Helper to safely parse MongoDB ObjectIds or keep string identifier
const toMongoId = (id) => {
  if (!id) return null;
  return ObjectId.isValid(id) ? new ObjectId(id) : id;
};

export const commonDelete = async (c) => {
  try {
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) {
      body = await c.req.parseBody();
    }

    const type = (body.type || c.req.query("type") || "").toUpperCase().trim();
    const targetId = body.id || body.targetId || c.req.query("id");
    const homeId = body.homeId || c.req.query("homeId");

    if (!type || !targetId) {
      return c.json({
        success: false,
        message: "Missing required parameters: 'type' (PRODUCT, ROOM, MEMBER) and 'id' are required.",
      }, 400);
    }

    const result = await withDatabase(mongoUri, async (db) => {
      // -------------------------------------------------------------
      // 1. DELETE PRODUCT / APPLIANCE
      // -------------------------------------------------------------
      if (type === "PRODUCT" || type === "DEVICE") {
        const devicesCollection = db.collection("devices");
        const queueCollection = db.collection("notification_queue");

        const query = ObjectId.isValid(targetId)
          ? { $or: [{ _id: new ObjectId(targetId) }, { deviceId: targetId }] }
          : { deviceId: targetId };

        const deleted = await devicesCollection.deleteOne(query);

        if (deleted.deletedCount === 0) {
          return { found: false, message: "Product/Device not found" };
        }

        // Clean up pending warranty notifications for this device
        await queueCollection.deleteMany({
          $or: [{ deviceId: targetId }, { deviceId: String(targetId) }],
          status: "PENDING",
        });

        return { found: true, message: "Product and pending warranty alerts deleted successfully" };
      }

      // -------------------------------------------------------------
      // 2. DELETE ROOM
      // -------------------------------------------------------------
      if (type === "ROOM") {
        const roomsCollection = db.collection("rooms");
        const devicesCollection = db.collection("devices");

        const roomQuery = ObjectId.isValid(targetId)
          ? { _id: new ObjectId(targetId) }
          : { roomId: targetId };

        const deleted = await roomsCollection.deleteOne(roomQuery);

        if (deleted.deletedCount === 0) {
          return { found: false, message: "Room not found" };
        }

        // Decoupled cascade: Unassign any devices mapped to this room
        await devicesCollection.updateMany(
          { $or: [{ roomId: targetId }, { roomId: toMongoId(targetId) }] },
          { $unset: { roomId: "", roomName: "" } }
        );

        return { found: true, message: "Room deleted and assigned appliances detached successfully" };
      }

      // -------------------------------------------------------------
      // 3. DELETE MEMBER (Revoke Home Access)
      // -------------------------------------------------------------
      if (type === "MEMBER") {
        if (!homeId) {
          return { found: false, validationError: true, message: "homeId is required to remove a member" };
        }

        const homesCollection = db.collection("homes");
        const homeQuery = ObjectId.isValid(homeId)
          ? { _id: new ObjectId(homeId) }
          : { homeId: homeId };

        // Pull the member reference (handles ObjectId, userId string, or phone)
        const updateResult = await homesCollection.updateOne(
          homeQuery,
          {
            $pull: {
              members: {
                $in: [targetId, toMongoId(targetId), String(targetId)],
              },
            },
          }
        );

        if (updateResult.matchedCount === 0) {
          return { found: false, message: "Home not found" };
        }

        return { found: true, message: "Member access removed from the home successfully" };
      }

      return { found: false, invalidType: true, message: `Unsupported type: '${type}'. Use PRODUCT, ROOM, or MEMBER.` };
    });

    if (result.invalidType || result.validationError) {
      return c.json({ success: false, message: result.message }, 400);
    }

    if (!result.found) {
      return c.json({ success: false, message: result.message }, 404);
    }

    return c.json({
      success: true,
      message: result.message,
    }, 200);

  } catch (error) {
    console.error("❌ Common Delete Error:", error.message);
    return c.json({
      success: false,
      message: "Internal Server Error during deletion",
      error: error.message,
    }, 500);
  }
};



export const deleteAccount = async (c) => {
  try {
    // 1. Extract verified mobile strictly from authenticated token/context
    const authUser = c.get("user");
    const rawMobile = authUser?.mobile || authUser?.phone_number || authUser?.UserInfo?.phoneNo || "";
    const cleanMobile = String(rawMobile).replace(/\D/g, "").slice(-10);

    if (cleanMobile.length !== 10) {
      return c.json({
        success: false,
        message: "Unauthorized: Invalid or missing phone number."
      }, 401);
    }

    const summary = await withDatabase(mongoUri, async (db) => {
      const usersCol = db.collection("users");
      const deletedUsersCol = db.collection("deleted-users");
      const homesCol = db.collection("homes");

      // 2. Locate user profile across standard formats
      const user = await usersCol.findOne({
        $or: [
          { mobile: cleanMobile },
          { mobile: `+91${cleanMobile}` },
          { phone: cleanMobile },
          { "UserInfo.phoneNo": cleanMobile }
        ]
      });

      if (!user) {
        throw new Error("USER_NOT_FOUND");
      }

      const originalUserId = user._id;
      const originalUserIdStr = originalUserId ? originalUserId.toString() : null;

      // 3. Prepare archival document
      const { _id, ...userData } = user;

      const archivedRecord = {
        _id: new ObjectId(),
        originalUserId: originalUserId,
        originalUserIdStr: originalUserIdStr,
        mobile: cleanMobile,
        ...userData,
        archivedAt: new Date(),
        archiveReason: "USER_ACCOUNT_DELETION"
      };

      // 4. Insert into deleted-users collection
      await deletedUsersCol.insertOne(archivedRecord);

      // 5. Remove member references from homes (using ObjectId & string representations)
      const userObjectRef = ObjectId.isValid(originalUserId) ? new ObjectId(originalUserId) : null;
      const memberRefsToRemove = [
        ...(userObjectRef ? [userObjectRef] : []),
        ...(originalUserIdStr ? [originalUserIdStr] : [])
      ];

      let homesUpdatedCount = 0;

      if (memberRefsToRemove.length > 0) {
        const homeUpdateResult = await homesCol.updateMany(
          {
            $or: [
              { members: { $in: memberRefsToRemove } },
              { memberIds: { $in: memberRefsToRemove } }
            ]
          },
          {
            $pull: {
              members: { $in: memberRefsToRemove },
              memberIds: { $in: memberRefsToRemove }
            }
          }
        );
        homesUpdatedCount = homeUpdateResult.modifiedCount || 0;
      }

      // 6. Delete strictly from active users collection
      const deleteResult = await usersCol.deleteOne({ _id: originalUserId });

      return {
        archived: true,
        deletedCount: deleteResult.deletedCount,
        originalUserId: originalUserIdStr,
        homesDetached: homesUpdatedCount
      };
    });

    return c.json({
      success: true,
      message: "User account deleted, archived, and detached from shared homes successfully.",
      data: summary
    }, 200);

  } catch (error) {
    console.error("❌ Delete Account Controller Error:", error);

    if (error.message === "USER_NOT_FOUND") {
      return c.json({
        success: false,
        message: "User account not found."
      }, 404);
    }

    return c.json({
      success: false,
      message: "Failed to delete account.",
      error: error.message
    }, 500);
  }
};


export const addMember = async (c) => {
  try {
    const body = await c.req.json().catch(async () => await c.req.parseBody());
    const { homeId, myMobile, newName, newMobile } = body;

    // 1. Validate required inputs
    if (!homeId || !myMobile || !newMobile || !newName) {
      return c.json({
        success: false,
        message: "Missing fields! homeId, myMobile, newName, and newMobile are required."
      }, 400);
    }

    const cleanHomeId = homeId.toString().trim();
    const cleanMyMobile = myMobile.toString().trim();
    const cleanNewMobile = newMobile.toString().trim();
    const cleanNewName = newName.toString().trim();

    if (!ObjectId.isValid(cleanHomeId)) {
      return c.json({ success: false, message: "Invalid homeId format." }, 400);
    }

    if (cleanMyMobile === cleanNewMobile) {
      return c.json({
        success: false,
        message: "You cannot add your own mobile number as a new member."
      }, 400);
    }

    const targetHomeId = new ObjectId(cleanHomeId);
    const numMyMobile = Number(cleanMyMobile);
    const numNewMobile = Number(cleanNewMobile);

    const result = await withDatabase(mongoUri, async (db) => {
      const usersCol = db.collection("users");
      const homesCol = db.collection("homes");
      const now = new Date().toISOString();

      // A. Verify requester exists
      const requester = await usersCol.findOne({
        $or: [
          { mobile: cleanMyMobile },
          { mobile: isNaN(numMyMobile) ? cleanMyMobile : numMyMobile }
        ]
      });

      if (!requester) {
        return { status: "REQUESTER_NOT_FOUND" };
      }

      // B. Verify home exists AND requester belongs to it
      const targetHome = await homesCol.findOne({
        _id: targetHomeId,
        $or: [
          { ownerId: requester._id },
          { userId: requester._id },
          { members: requester._id },
          { memberIds: requester._id }
        ]
      });

      if (!targetHome) {
        return { status: "HOME_NOT_FOUND" };
      }

      // C. Upsert the new member user in users collection matching schema standard
      const newMemberUser = await usersCol.findOneAndUpdate(
        {
          $or: [
            { mobile: cleanNewMobile },
            { mobile: isNaN(numNewMobile) ? cleanNewMobile : numNewMobile }
          ]
        },
        {
          $setOnInsert: {
            name: cleanNewName,
            mobile: cleanNewMobile,
            createdAt: now,
            UserInfo: {
              name: cleanNewName,
              phoneNo: cleanNewMobile,
              role: "member"
            },
            PlatformInfo: {
              devices: []
            }
          },
          $set: { updatedAt: now }
        },
        { upsert: true, returnDocument: "after" }
      );

      // D. Check if already a member in this home
      const memberArray = targetHome.members || targetHome.memberIds || [];
      const isAlreadyMember = memberArray.some(
        (id) => id.toString() === newMemberUser._id.toString()
      );

      if (isAlreadyMember) {
        return { status: "ALREADY_EXISTS" };
      }

      // E. Add member's ObjectId to home
      await homesCol.updateOne(
        { _id: targetHomeId },
        {
          $addToSet: {
            members: newMemberUser._id,
            memberIds: newMemberUser._id
          },
          $set: { updatedAt: now }
        }
      );

      return { status: "SUCCESS", newUserId: newMemberUser._id };
    });

    if (result.status === "REQUESTER_NOT_FOUND") {
      return c.json({ success: false, message: "Your user account was not found." }, 404);
    }

    if (result.status === "HOME_NOT_FOUND") {
      return c.json({
        success: false,
        message: "Home not found or you do not have permission to modify this home."
      }, 404);
    }

    if (result.status === "ALREADY_EXISTS") {
      return c.json({
        success: false,
        message: "This mobile number is already added as a member in this household."
      }, 400);
    }

    return c.json({
      success: true,
      message: `${cleanNewName} added successfully!`,
      data: { homeId: cleanHomeId, memberUserId: result.newUserId }
    }, 200);

  } catch (error) {
    console.error("❌ Add Member Controller Error:", error);
    return c.json({ success: false, message: "Internal Server Error", error: error.message }, 500);
  }
};


const FREE_GEMINI_KEYS = [
  process.env.KEY_1,
  process.env.KEY_2,
  process.env.KEY_3,
].filter(Boolean);

let currentFreeKeyIndex = 0;

// 2. Production Master Pay-As-You-Go Key
const MASTER_GEMINI_KEY = process.env.GEMINI_MASTER_KEY;

// 3. Whitelisted Test Mobile Numbers (Normalized 10 digits)
const TEST_NUMBERS = new Set([
  "1111111111",
  "2222222222",
  "3333333333",
  "4444444444",
  "5555555555",
  "9999999999"
]);

const GEMINI_MODEL = "gemini-3.8-flash";

export const AIassist = async (c) => {
  try {
    const { imageBase64, mimeType = "image/jpeg", mobile: bodyMobile } = await c.req.json();

    if (!imageBase64) {
      return c.json({ success: false, message: "No imageBase64 provided" }, 400);
    }

    // Strip data URI prefix if present
    const cleanBase64 = imageBase64.replace(/^data:image\/[a-z]+;base64,/, "");

    // Resolve and normalize caller's phone number
    const currentUser = c.get("user");
    const rawMobile =
      currentUser?.mobile ||
      currentUser?.UserInfo?.phoneNo ||
      c.get("userMobile") ||
      c.req.header("x-user-phone") ||
      c.req.header("x-phone-no") ||
      bodyMobile ||
      "";

    const cleanMobile = rawMobile
      .toString()
      .replace(/\D/g, "")
      .replace(/^91(?=\d{10}$)/, "");

    const isTestUser = TEST_NUMBERS.has(cleanMobile);

    const promptText = `Identify the object in the image.
Allowed categories: Serviceable home appliances, electronics, electrical fittings, or plumbing (e.g., TV, Fridge, AC, Washing Machine, Geyser, Fan, Tap).

If the object does NOT belong to these categories (e.g., dustbin, furniture, clothing, food, trash), return:
{"brand": null, "product": null}

If valid, return a raw JSON object with keys "brand" (string or null) and "product" (standardized name).
Return ONLY the raw JSON object, no markdown.`;

    let responseText;

    // -------------------------------------------------------------
    // SCENARIO A: REAL / PRODUCTION USER -> Master Key (Pay-As-You-Go)
    // -------------------------------------------------------------
    if (!isTestUser) {
      if (!MASTER_GEMINI_KEY) {
        console.error("❌ Master Gemini API key is missing from environment variables.");
        return c.json({ success: false, message: "Service temporarily unavailable: Master API key not configured." }, 500);
      }

      console.log(`💳 Production User (${cleanMobile || "Unknown"}): Routing to Pay-As-You-Go Master Key`);
      const ai = new GoogleGenAI({ apiKey: MASTER_GEMINI_KEY });

      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: [
          {
            inlineData: {
              mimeType: mimeType,
              data: cleanBase64,
            },
          },
          promptText,
        ],
        config: {
          responseMimeType: "application/json",
        },
      });

      responseText = response.text;
    }
    // -------------------------------------------------------------
    // SCENARIO B: TEST USER -> Rotating Free Keys
    // -------------------------------------------------------------
    else {
      if (FREE_GEMINI_KEYS.length === 0) {
        return c.json({ success: false, message: "No free-tier testing API keys configured." }, 500);
      }

      console.log(`🧪 Test User (${cleanMobile}): Routing to Free-Tier Rotating Keys`);
      let geminiAttempts = 0;

      while (geminiAttempts < FREE_GEMINI_KEYS.length) {
        const apiKey = FREE_GEMINI_KEYS[currentFreeKeyIndex];

        try {
          console.log(`🤖 Attempting Free Gemini Key at index: ${currentFreeKeyIndex}`);
          const ai = new GoogleGenAI({ apiKey });

          const response = await ai.models.generateContent({
            model: GEMINI_MODEL,
            contents: [
              {
                inlineData: {
                  mimeType: mimeType,
                  data: cleanBase64,
                },
              },
              promptText,
            ],
            config: {
              responseMimeType: "application/json",
            },
          });

          responseText = response.text;
          console.log("✅ Free Gemini Key execution successful!");
          break;
        } catch (err) {
          console.warn(`⚠️ Free Gemini key index ${currentFreeKeyIndex} failed: ${err.message}`);
          const status = err.status || err.code;
          if (status === 429 || /quota|rate/i.test(err.message)) {
            geminiAttempts++;
            currentFreeKeyIndex = (currentFreeKeyIndex + 1) % FREE_GEMINI_KEYS.length;
          } else {
            throw err;
          }
        }
      }

      if (!responseText) {
        return c.json(
          { success: false, message: "All free Gemini API keys failed or quota exceeded." },
          429
        );
      }
    }

    // Parse output safely
    // Parse output safely
    const cleanedText = responseText.replace(/```json|```/g, "").trim();
    let parsedResult;
    try {
      parsedResult = JSON.parse(cleanedText);
    } catch (_) {
      parsedResult = { brand: null, product: null };
    }

    // Check if the model identified a valid serviceable appliance
    if (!parsedResult.product) {
      return c.json({
        success: false,
        message: "Item not recognized as a serviceable appliance. Please take a clear picture of a supported electronic or appliance.",
      }, 400);
    }

    return c.json({
      success: true,
      data: parsedResult,
    }, 200);

  } catch (error) {
    console.error("❌ AI Assist Error:", error.message);
    return c.json(
      { success: false, message: "Failed to identify product from image", error: error.message },
      500
    );
  }
};

export const getSubmissionByMobile = async (c) => {
  try {
    const mobile = c.req.query("mobile");

    if (!mobile) {
      return c.json({
        success: false,
        message: "Mobile number is required as a query parameter."
      }, 400);
    }

    const cleanMobile = mobile.trim();
    const numMobile = Number(cleanMobile);

    const homes = await withDatabase(mongoUri, async (db) => {
      // 1. Fetch User by Mobile
      const user = await db.collection("users").findOne({
        $or: [
          { mobile: cleanMobile },
          { mobile: isNaN(numMobile) ? cleanMobile : numMobile }
        ]
      });

      if (!user) {
        return [];
      }

      const userIdStr = user._id.toString();
      const userIdObj = user._id instanceof ObjectId ? user._id : new ObjectId(user._id);

      // 2. Aggregate Homes
      const rawHomes = await db.collection("homes").aggregate([
        // Match candidates
        {
          $match: {
            $or: [
              {
                $expr: {
                  $let: {
                    vars: { safeMembers: { $ifNull: ["$members", []] } },
                    in: {
                      $or: [
                        { $in: [userIdObj, "$$safeMembers"] },
                        { $in: [userIdStr, "$$safeMembers"] }
                      ]
                    }
                  }
                }
              },
              { userId: userIdObj },
              { userId: userIdStr },
              { ownerId: userIdObj },
              { ownerId: userIdStr },
              { createdBy: userIdObj },
              { createdBy: userIdStr },
              { mobile: cleanMobile },
              { mobile: isNaN(numMobile) ? cleanMobile : numMobile }
            ]
          }
        },

        // ★ Primary uniqueness: always group by real document _id
        {
          $group: {
            _id: "$_id",
            doc: { $first: "$$ROOT" }
          }
        },
        {
          $replaceRoot: {
            newRoot: "$doc"
          }
        },

        // Optional secondary collapse by name (only useful if you still have
        // dirty test documents that share a name but have different _ids)
        {
          $group: {
            _id: { $ifNull: ["$name", "$_id"] },
            doc: { $first: "$$ROOT" }
          }
        },
        {
          $replaceRoot: {
            newRoot: "$doc"
          }
        },

        // Prepare ID variants for joins
        {
          $addFields: {
            homeIdVariants: ["$_id", { $toString: "$_id" }]
          }
        },

        // Join Users
        {
          $lookup: {
            from: "users",
            let: { memberList: { $ifNull: ["$members", []] } },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $or: [
                      { $in: ["$_id", "$$memberList"] },
                      { $in: [{ $toString: "$_id" }, "$$memberList"] }
                    ]
                  }
                }
              },
              { $project: { createdAt: 0, updatedAt: 0 } }
            ],
            as: "members"
          }
        },

        // Join Rooms
        {
          $lookup: {
            from: "rooms",
            let: { hVariants: "$homeIdVariants" },
            pipeline: [
              {
                $match: {
                  $expr: { $in: ["$homeId", "$$hVariants"] }
                }
              }
            ],
            as: "rooms"
          }
        },

        // Join Devices
        {
          $lookup: {
            from: "devices",
            let: { hVariants: "$homeIdVariants" },
            pipeline: [
              {
                $match: {
                  $expr: { $in: ["$homeId", "$$hVariants"] }
                }
              }
            ],
            as: "devices"
          }
        },

        // Nest Devices into Rooms
        {
          $addFields: {
            rooms: {
              $map: {
                input: "$rooms",
                as: "room",
                in: {
                  $mergeObjects: [
                    "$$room",
                    {
                      devices: {
                        $filter: {
                          input: "$devices",
                          as: "device",
                          cond: {
                            $or: [
                              { $eq: ["$$device.roomId", "$$room._id"] },
                              {
                                $eq: [
                                  { $toString: "$$device.roomId" },
                                  { $toString: "$$room._id" }
                                ]
                              }
                            ]
                          }
                        }
                      }
                    }
                  ]
                }
              }
            }
          }
        },
        // Expose verification proofs cleanly at the top level of each home
        {
          $addFields: {
            addressProofUrl: user.addressProofUrl || null,
            aadhaarProofUrl: user.aadhaarProofUrl || null,
            isVerified: user.isVerified || false
          }
        },

        {
          $project: {
            homeIdVariants: 0,
            devices: 0
          }
        }
      ]).toArray();

      // Final safety net – key purely by _id
      const uniqueMap = new Map();
      for (const home of rawHomes) {
        const key = home._id.toString();
        if (!uniqueMap.has(key)) {
          uniqueMap.set(key, home);
        }
      }

      return Array.from(uniqueMap.values());
    });

    if (!homes || homes.length === 0) {
      return c.json({
        success: false,
        message: "No household records found for this mobile number.",
        count: 0,
        data: []
      }, 404);
    }

    return c.json({
      success: true,
      message: `Found ${homes.length} household(s) associated with this request.`,
      count: homes.length,
      data: homes
    }, 200);

  } catch (error) {
    console.error("❌ Get Submission Controller Error:", error);
    return c.json({
      success: false,
      message: "Internal Server Error",
      error: error.message
    }, 500);
  }
};


//Shift endpoint: Move devices from one home/room to another, or shift specific devices by deviceId
export const shiftDevices = async (c) => {
  try {
    // 1. Authenticated user from requireAuth middleware
    const currentUser = c.get("user");
    if (!currentUser) {
      return c.json({ success: false, message: "Unauthorized: Active session required." }, 401);
    }
    const currentUserId = currentUser._id;

    // 2. Parse request body
    const body = await c.req.json().catch(async () => await c.req.parseBody());
    const {
      deviceIds,        // Array of deviceId strings (e.g., ["DEV-..."]) or string ObjectId
      sourceRoomId,     // Optional: Shift all devices from this room
      sourceHomeId,     // Optional: Shift all devices from this home
      targetHomeId,     // Required: Target home
      targetRoomId,     // Optional: Specific destination room ID
      targetRoomName    // Optional: Target room name (finds or auto-creates room)
    } = body;

    // 3. Validation
    if (!targetHomeId || !ObjectId.isValid(targetHomeId)) {
      return c.json({ success: false, message: "A valid targetHomeId is required." }, 400);
    }

    const hasSpecificDevices = Array.isArray(deviceIds) && deviceIds.length > 0;
    const hasSourceScope = Boolean(sourceRoomId || sourceHomeId);

    if (!hasSpecificDevices && !hasSourceScope) {
      return c.json({
        success: false,
        message: "Specify either 'deviceIds' array, 'sourceRoomId', or 'sourceHomeId' to shift."
      }, 400);
    }

    const cleanTargetHomeId = new ObjectId(targetHomeId.toString().trim());

    // 4. Database Operations
    const result = await withDatabase(process.env.MONGODB_URI, async (db) => {
      const homesCol = db.collection("homes");
      const roomsCol = db.collection("rooms");
      const devicesCol = db.collection("devices");
      const now = new Date().toISOString();

      // STEP A: Verify user has access to target home
      const targetHome = await homesCol.findOne({
        _id: cleanTargetHomeId,
        $or: [
          { ownerId: currentUserId },
          { members: currentUserId },
          { memberIds: currentUserId }
        ]
      });

      if (!targetHome) {
        throw new Error("TARGET_HOME_FORBIDDEN_OR_NOT_FOUND");
      }

      // STEP B: Resolve Target Room (by targetRoomId or targetRoomName)
      let resolvedTargetRoomId = null;
      let resolvedTargetRoomName = "";

      if (targetRoomId && ObjectId.isValid(targetRoomId)) {
        const roomDoc = await roomsCol.findOne({
          _id: new ObjectId(targetRoomId.toString().trim()),
          $or: [
            { homeId: cleanTargetHomeId },
            { homeId: cleanTargetHomeId.toString() }
          ]
        });

        if (!roomDoc) {
          throw new Error("TARGET_ROOM_NOT_FOUND");
        }
        resolvedTargetRoomId = roomDoc._id;
        resolvedTargetRoomName = roomDoc.roomName;
      } else if (targetRoomName) {
        const cleanName = targetRoomName.toString().trim();
        const escapedName = cleanName.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");

        let roomDoc = await roomsCol.findOne({
          $or: [
            { homeId: cleanTargetHomeId },
            { homeId: cleanTargetHomeId.toString() }
          ],
          roomName: { $regex: new RegExp(`^${escapedName}$`, "i") }
        });

        if (!roomDoc) {
          const newRoomResult = await roomsCol.insertOne({
            homeId: cleanTargetHomeId,
            roomName: cleanName,
            createdAt: now,
            updatedAt: now
          });
          resolvedTargetRoomId = newRoomResult.insertedId;
          resolvedTargetRoomName = cleanName;
        } else {
          resolvedTargetRoomId = roomDoc._id;
          resolvedTargetRoomName = roomDoc.roomName;
        }
      } else {
        return { error: "TARGET_ROOM_REQUIRED" };
      }

      // STEP C: Build match query for devices to shift
      const deviceQuery = {};

      if (hasSpecificDevices) {
        // Support both custom device string IDs ('DEV-...') and MongoDB ObjectIds
        const objectIdCandidates = deviceIds
          .filter((id) => ObjectId.isValid(id))
          .map((id) => new ObjectId(id));

        deviceQuery.$or = [
          { deviceId: { $in: deviceIds } },
          { _id: { $in: objectIdCandidates } }
        ];
      } else if (sourceRoomId) {
        const cleanSourceRoomId = ObjectId.isValid(sourceRoomId)
          ? new ObjectId(sourceRoomId)
          : sourceRoomId;

        deviceQuery.$or = [
          { roomId: cleanSourceRoomId },
          { roomId: cleanSourceRoomId.toString() }
        ];
      } else if (sourceHomeId) {
        const cleanSourceHomeId = ObjectId.isValid(sourceHomeId)
          ? new ObjectId(sourceHomeId)
          : sourceHomeId;

        deviceQuery.$or = [
          { homeId: cleanSourceHomeId },
          { homeId: cleanSourceHomeId.toString() }
        ];
      }

      // STEP D: Execute update
      const updatePayload = {
        $set: {
          homeId: cleanTargetHomeId,
          roomId: resolvedTargetRoomId,
          updatedAt: now
        }
      };

      const updateResult = await devicesCol.updateMany(deviceQuery, updatePayload);

      return {
        matchedCount: updateResult.matchedCount,
        modifiedCount: updateResult.modifiedCount,
        targetHomeId: cleanTargetHomeId,
        targetRoomId: resolvedTargetRoomId,
        targetRoomName: resolvedTargetRoomName
      };
    });

    if (result.error === "TARGET_ROOM_REQUIRED") {
      return c.json({
        success: false,
        message: "A target room is required. Provide either 'targetRoomId' or 'targetRoomName'."
      }, 400);
    }

    return c.json({
      success: true,
      message: `Successfully shifted ${result.modifiedCount} device(s).`,
      data: result
    }, 200);

  } catch (error) {
    console.error("❌ Shift Devices Controller Error:", error);

    if (error.message === "TARGET_HOME_FORBIDDEN_OR_NOT_FOUND") {
      return c.json({
        success: false,
        message: "Target home does not exist or you do not have permission to access it."
      }, 403);
    }

    if (error.message === "TARGET_ROOM_NOT_FOUND") {
      return c.json({
        success: false,
        message: "The specified targetRoomId was not found in the target home."
      }, 404);
    }

    return c.json({ success: false, message: "Internal Server Error", error: error.message }, 500);
  }
};


export const submitAppFeedback = async (c) => {
  try {
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) {
      body = await c.req.parseBody().catch(() => ({}));
    }

    const rawName = body.name || body.userName || "Guest";
    const rawPhone = body.phone || body.cust_number || body.mobile || "";
    const rawFeedback = body.feedback || body.message || body.notes || "";

    const cleanValue = (val) => {
      if (!val) return "";
      const sanitized = String(val).trim();
      const upper = sanitized.toUpperCase();
      if (upper === "N/A" || upper === "UNDEFINED" || upper === "NULL") return "";
      return sanitized;
    };

    const name = cleanValue(rawName);
    const phone = cleanValue(rawPhone);
    const feedback = cleanValue(rawFeedback);

    if (!name || !phone || !feedback) {
      return c.json({
        success: false,
        message: "Missing required fields: name, phone, and feedback are required.",
      }, 400);
    }

    // 1. Retrieve or auto-provision the "App Feedback" board
    const { boardId, listId } = await getOrCreateAppFeedbackBoard();

    // 2. Create card in Wekan under the "New" list
    const cardId = await createAppFeedbackCard(boardId, listId, {
      name,
      phone,
      feedback,
    });

    return c.json({
      success: true,
      message: "Feedback submitted successfully.",
      data: {
        cardId,
      },
    }, 201);

  } catch (error) {
    console.error("❌ Submit App Feedback Controller Error:", error);
    return c.json({
      success: false,
      message: "Failed to submit feedback.",
      error: error.message,
    }, 500);
  }
};