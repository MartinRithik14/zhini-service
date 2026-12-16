import 'dotenv/config';
import axios from "axios";
import { withDatabase } from '../utils/config.js';
import {  notifyUserByMobile } from '../utils/fcmHelper.js';
import { scrapeServiceCenters } from '../services/scrapeService.js';
import { ObjectId } from "mongodb";
import { uploadToR2 } from "../services/r2.service.js";
import { createServiceCard, moveCardToList, createProviderBoard, getWekanAuthHeaders } from '../services/wekan.js';

const mongoUri = process.env.MONGODB_URI;
// 1 Month / 30 Days (new)
const CACHE_EXPIRATION_MS = 30 * 24 * 60 * 60 * 1000; //One month cache 
const GOOGLE_PLACES_API_KEY = process.env.GOOGLE_PLACES_API_KEY;

const getCoordinatesFromLocation = async (address, pincode) => {
  try {
    const query = encodeURIComponent(`${address || ''} ${pincode || ''}`.trim());
    const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${query}`, {
      headers: { "User-Agent": "ZhiniServiceApp/1.0" }
    });
    const data = await res.json();
    if (data && data.length > 0) {
      return [parseFloat(data[0].lon), parseFloat(data[0].lat)];
    }
  } catch (err) {
    console.warn("⚠️ Geocoding failed, falling back to default coordinates:", err.message);
  }
  // Fallback coordinates if geocoding service fails
  return [80.1918, 12.9171];
};

// 📍 Resolve Pincode to Lat/Lng with Permanent MongoDB Caching
export const getCoordinatesFromPincode = async (pincode, db) => {
  if (!pincode || !/^\d{6}$/.test(pincode.trim())) return null;
  const cleanPin = pincode.trim();

  try {
    const geoCache = db.collection('pincode_cache');
    const cached = await geoCache.findOne({ pincode: cleanPin });
    if (cached && cached.location?.lat && cached.location?.lng) {
      return cached.location;
    }

    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${cleanPin}&components=country:IN&key=${GOOGLE_PLACES_API_KEY}`;
    const res = await axios.get(url);

    if (res.data.status === 'OK' && res.data.results.length > 0) {
      const loc = res.data.results[0].geometry.location;
      const coordinates = { lat: loc.lat, lng: loc.lng };

      await geoCache.updateOne(
        { pincode: cleanPin },
        { $set: { pincode: cleanPin, location: coordinates, updatedAt: new Date() } },
        { upsert: true }
      );

      return coordinates;
    }
  } catch (err) {
    console.warn(`⚠️ Pincode geocode lookup failed for ${cleanPin}:`, err.message);
  }

  return null;
};

// Clean phone numbers to last 10 digits to prevent string format mismatches
const normalizePhone = (phone) => {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

export const calculateDistanceKm = (lat1, lon1, lat2, lon2) => {
  const toRad = (angle) => (angle * Math.PI) / 180;
  const EARTH_RADIUS_KM = 6371;

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return EARTH_RADIUS_KM * c;
};



export const getNearbyService = async (c) => {
  try {
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) {
      // Body was empty or not JSON; fallback to query params
    }

    // Customer Phone from Auth Header
    const customerPhoneHeader = c.req.header('x-user-phone') || '';
    const cleanCustomerPhone = normalizePhone(customerPhoneHeader);

    const rawBrand = body.brand || c.req.query('brand') || '';
    const rawProduct = body.product || c.req.query('product') || '';
    const rawHomeId = body.homeId || body.home_id || c.req.query('homeId') || '';

    // Mobile fallback coordinates
    const rawLat = body.latitude ?? body.lat ?? c.req.query('latitude') ?? c.req.query('lat') ?? null;
    const rawLng = body.longitude ?? body.lng ?? c.req.query('longitude') ?? c.req.query('lng') ?? null;

    let lat = rawLat !== null && !isNaN(parseFloat(rawLat)) ? parseFloat(rawLat) : null;
    let lng = rawLng !== null && !isNaN(parseFloat(rawLng)) ? parseFloat(rawLng) : null;

    const isUnderWarranty =
      body.isUnderWarranty === true ||
      body.inWarranty === true ||
      c.req.query('isUnderWarranty') === 'true' ||
      c.req.query('inWarranty') === 'true';

    const cleanValue = (val) => {
      if (!val) return '';
      const sanitized = String(val).trim();
      const upper = sanitized.toUpperCase();
      if (upper === 'N/A' || upper === 'UNDEFINED' || upper === 'NULL') return '';
      return sanitized;
    };

    const brand = cleanValue(rawBrand);
    const product = cleanValue(rawProduct);
    const homeId = cleanValue(rawHomeId);

    if (!brand && !product) {
      return c.json({
        success: false,
        message: 'At least one search term (brand or product) is required.'
      }, 400);
    }

    const response = await withDatabase(mongoUri, async (db) => {
      const homesCollection = db.collection('homes');
      const cacheCollection = db.collection('service_cache');

      // -------------------------------------------------------------
      // 1. Resolve Coordinates (Priority: Home ID DB -> Mobile Fallback)
      // -------------------------------------------------------------
      if (homeId) {
        const homeQuery = {
          $or: [
            ...(ObjectId.isValid(homeId) ? [{ _id: new ObjectId(homeId) }] : []),
            { _id: homeId },
            { homeId: homeId }
          ]
        };

        const homeDoc = await homesCollection.findOne(homeQuery);

        if (homeDoc) {
          if (
            homeDoc.latitude !== undefined && homeDoc.latitude !== null &&
            homeDoc.longitude !== undefined && homeDoc.longitude !== null
          ) {
            const hLat = parseFloat(homeDoc.latitude);
            const hLng = parseFloat(homeDoc.longitude);
            if (!isNaN(hLat) && !isNaN(hLng)) {
              lat = hLat;
              lng = hLng;
            }
          } else if (
            Array.isArray(homeDoc.location?.coordinates) &&
            homeDoc.location.coordinates.length === 2
          ) {
            const hLng = parseFloat(homeDoc.location.coordinates[0]);
            const hLat = parseFloat(homeDoc.location.coordinates[1]);
            if (!isNaN(hLat) && !isNaN(hLng)) {
              lat = hLat;
              lng = hLng;
            }
          }
        }
      }

      const hasCoordinates = lat !== null && !isNaN(lat) && lng !== null && !isNaN(lng);

      if (!hasCoordinates) {
        console.warn(`⚠️ Coordinates Missing: homeId="${homeId}", mobileLat="${rawLat}", mobileLng="${rawLng}"`);
        throw new Error('NO_COORDINATES_AVAILABLE');
      }

      const userCoords = { lat, lng };
      const coordCacheSlug = `${lat.toFixed(2)}_${lng.toFixed(2)}`;

      // -------------------------------------------------------------
      // TIER 1: ACTIVE WARRANTY -> Google Places
      // -------------------------------------------------------------
      if (isUnderWarranty) {
        const cacheKey = `tier1_${brand}_${product}_${coordCacheSlug}`.toLowerCase().replace(/[^a-z0-9]/g, '');

        const cached = await cacheCollection.findOne({ key: cacheKey });
        if (cached && (Date.now() - cached.timestamp) < CACHE_EXPIRATION_MS) {
          return { tier: 1, tierName: 'Brand Authorized', data: cached.data };
        }

        const centers = await scrapeServiceCenters(brand, product, userCoords, {
          authorizedOnly: true,
          maxDistanceKm: 75
        });

        if (centers.length > 0) {
          await cacheCollection.updateOne(
            { key: cacheKey },
            { $set: { key: cacheKey, data: centers, timestamp: Date.now() } },
            { upsert: true }
          );
        }

        return { tier: 1, tierName: 'Brand Authorized', data: centers };
      }

      // -------------------------------------------------------------
      // TIER 2: OUT OF WARRANTY -> Zhini Verified Providers
      // -------------------------------------------------------------
      try {
        const providerCollection = db.collection('service-providers');
        const wekanCollection = db.collection('wekan-service');

        const targetProductTag = normalizeTag(product);
        const targetBrandTag = normalizeTag(brand);

        const activeProviders = await providerCollection.find({ status: 'active' }).toArray();

        const matchingProviders = activeProviders
          .map((provider) => {
            const providerTags = Array.isArray(provider.expertise)
              ? provider.expertise.map(normalizeTag)
              : [];

            const isTagMatch = providerTags.some((tag) => {
              if (targetProductTag && (tag.includes(targetProductTag) || targetProductTag.includes(tag))) {
                return true;
              }
              if (targetBrandTag && (tag.includes(targetBrandTag) || targetBrandTag.includes(tag))) {
                return true;
              }
              return false;
            });

            if (!isTagMatch) return null;

            let pLat = null;
            let pLng = null;

            if (Array.isArray(provider.location?.coordinates) && provider.location.coordinates.length === 2) {
              pLng = parseFloat(provider.location.coordinates[0]);
              pLat = parseFloat(provider.location.coordinates[1]);
            } else if (provider.latitude !== undefined && provider.longitude !== undefined) {
              pLat = parseFloat(provider.latitude);
              pLng = parseFloat(provider.longitude);
            }

            if (pLat === null || isNaN(pLat) || pLng === null || isNaN(pLng)) {
              return null;
            }

            const distanceKm = parseFloat(
              calculateDistanceKm(lat, lng, pLat, pLng).toFixed(2)
            );
            const operationalRadius = Number(provider.serviceRadiusKm) || 15;

            if (distanceKm > operationalRadius) {
              return null;
            }

            return {
              ...provider,
              distanceKm,
            };
          })
          .filter(Boolean);

        if (matchingProviders.length > 0) {
          let userPastMobiles = new Set();
          if (cleanCustomerPhone) {
            const customerTickets = await wekanCollection.find({
              'customerDetails.phone': { $regex: cleanCustomerPhone }
            }).toArray();

            customerTickets.forEach((t) => {
              if (t.assignedTo) {
                userPastMobiles.add(normalizePhone(t.assignedTo));
              }
            });
          }

          const rankedProviders = matchingProviders.map((provider) => {
            const pPhone = normalizePhone(provider.mobile);
            const hasUsedBefore = userPastMobiles.has(pPhone);
            const parsedRating = provider.rating ? parseFloat(provider.rating) : 4.5;

            return {
              id: provider._id,
              name: provider.name,
              mobile: provider.mobile,
              address: provider.address,
              shopImageUrl: provider.shopImageUrl || null,
              serviceRadiusKm: provider.serviceRadiusKm || 15,
              distanceKm: provider.distanceKm,
              rating: parsedRating,
              totalReviews: provider.totalReviews || 0,
              gstNumber: provider.gstNumber || null,
              expertise: provider.expertise || [],
              hasUsedBefore,
            };
          });

          rankedProviders.sort((a, b) => {
            if (a.hasUsedBefore !== b.hasUsedBefore) {
              return b.hasUsedBefore ? 1 : -1;
            }
            if (b.rating !== a.rating) {
              return b.rating - a.rating;
            }
            return a.distanceKm - b.distanceKm;
          });

          return {
            tier: 2,
            tierName: 'Zhini Verified Partner',
            data: rankedProviders
          };
        }
      } catch (err) {
        console.warn(`⚠️ Tier 2 execution failed or bypassed: ${err.message}`);
      }

      // -------------------------------------------------------------
      // TIER 3 (Fallback): OUT OF WARRANTY -> Google Places
      // -------------------------------------------------------------
      const cacheKeyTier3 = `tier3_${brand}_${product}_${coordCacheSlug}`.toLowerCase().replace(/[^a-z0-9]/g, '');

      const cachedTier3 = await cacheCollection.findOne({ key: cacheKeyTier3 });
      if (cachedTier3 && (Date.now() - cachedTier3.timestamp) < CACHE_EXPIRATION_MS) {
        return { tier: 3, tierName: 'General Top Rated', data: cachedTier3.data };
      }

      const rawCenters = await scrapeServiceCenters(brand, product, userCoords, {
        authorizedOnly: false,
        maxDistanceKm: 75
      });

      const finalCenters = rawCenters.slice(0, 20);

      if (finalCenters.length > 0) {
        await cacheCollection.updateOne(
          { key: cacheKeyTier3 },
          { $set: { key: cacheKeyTier3, data: finalCenters, timestamp: Date.now() } },
          { upsert: true }
        );
      }

      return { tier: 3, tierName: 'General Top Rated', data: finalCenters };
    });

    const hasResults = response.data && response.data.length > 0;

    return c.json({
      success: true,
      tier: response.tier,
      tierName: response.tierName,
      count: response.data.length,
      message: hasResults
        ? 'Service centers retrieved successfully'
        : 'No authorized or repair service centers found within your area (75 km).',
      data: response.data
    }, 200);

  } catch (error) {
    if (error.message === 'NO_COORDINATES_AVAILABLE') {
      return c.json({
        success: false,
        message: 'Could not determine location. Please provide a valid homeId with saved coordinates or enable device location.'
      }, 400);
    }

    console.error('❌ Service Controller Error:', error);
    return c.json({ success: false, message: 'Internal Server Error', error: error.message }, 500);
  }
};


//Service Provider Part//

export const getServiceProviderByMobile = async (c) => {
  try {
    // 1. Extract mobile number from query params
    const mobile = c.req.query("mobile");

    // 2. Validate input
    if (!mobile) {
      return c.json({
        success: false,
        message: "Mobile number is required as a query parameter."
      }, 400);
    }

    const cleanMobile = mobile.trim();

    // 3. Query database using withDatabase wrapper
    const providers = await withDatabase(mongoUri, async (db) => {
      const collection = db.collection("service-providers");

      // Find all matching service provider profiles for this mobile
      return await collection.find({ mobile: cleanMobile }).toArray();
    });

    // 4. Handle case where no record is found
    if (!providers || providers.length === 0) {
      return c.json({
        success: false,
        message: "No service provider profile found for this mobile number.",
        count: 0,
        data: []
      }, 404);
    }

    // 5. Return success response
    return c.json({
      success: true,
      message: `Successfully retrieved ${providers.length} service provider record(s).`,
      count: providers.length,
      data: providers
    }, 200);

  } catch (error) {
    console.error("❌ Get Service Provider Controller Error:", error);
    return c.json({
      success: false,
      message: "Internal Server Error",
      error: error.message
    }, 500);
  }
};

// Helper to normalize any tag string into a clean lowercase slug
export const normalizeTag = (tag) => {
  return String(tag || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_') // Replace spaces, hyphens, symbols with underscores
    .replace(/^_+|_+$/g, '');   // Trim leading/trailing underscores
};

export const createServiceProvider = async (c) => {
  try {
const contentType = c.req.header('content-type') || '';
let body = {};

if (contentType.includes('application/json')) {
  body = await c.req.json().catch(() => ({}));
} else {
  body = await c.req.parseBody({ all: true }).catch(() => ({}));
}

    const name = body['name'];
    const mobile = body['mobile'];
    const range = body['range'] || body['serviceRadiusKm'];
    const expertiseInput = body['expertise'];
    const gstNumber = body['gstNumber'] || null;
    const address = body['address'];
    const pincode = body['pincode'] || null;

    // Incoming coordinates from onboarding pin-drop
    const rawLat = body['latitude'] ?? body['lat'] ?? null;
    const rawLng = body['longitude'] ?? body['lng'] ?? null;

    if (!name || !mobile || !range || !expertiseInput || !address) {
      return c.json({
        success: false,
        message: 'Missing required fields: name, mobile, range/serviceRadiusKm, expertise, or address.'
      }, 400);
    }

    const cleanMobile = mobile.trim();

    // 🏷️ Tag Normalization: sanitize tags to lowercase slugs (e.g., ["ac_repair", "laptop", "washing_machine"])
    let rawTags = [];
    if (typeof expertiseInput === 'string') {
      rawTags = expertiseInput.split(',').map((e) => e.trim());
    } else if (Array.isArray(expertiseInput)) {
      rawTags = expertiseInput.map((e) => String(e).trim());
    }

    const expertise = [...new Set(rawTags.map(normalizeTag).filter(Boolean))];

    if (expertise.length === 0) {
      return c.json({
        success: false,
        message: 'At least one valid expertise tag is required (e.g. laptop, ac_repair).'
      }, 400);
    }

    // 📍 Coordinate Resolution: Pin drop coordinates take absolute precedence
    let pLat = rawLat !== null && !isNaN(parseFloat(rawLat)) ? parseFloat(rawLat) : null;
    let pLng = rawLng !== null && !isNaN(parseFloat(rawLng)) ? parseFloat(rawLng) : null;

    if (pLat === null || pLng === null) {
      // Fallback geocode only if coordinates were not supplied by the client
      const fallbackCoords = await getCoordinatesFromLocation(address, pincode);
      if (Array.isArray(fallbackCoords) && fallbackCoords.length === 2) {
        pLng = parseFloat(fallbackCoords[0]);
        pLat = parseFloat(fallbackCoords[1]);
      }
    }

    if (pLat === null || pLng === null) {
      return c.json({
        success: false,
        message: 'Accurate shop location (latitude/longitude or geocodable address) is required.'
      }, 400);
    }

    // Upload shop photo directly to Cloudflare R2 if provided
    let shopImageUrl = null;
    const photoFile = body['photo'];
    if (photoFile && (photoFile instanceof File || (typeof photoFile === 'object' && photoFile.name))) {
      shopImageUrl = await uploadToR2(photoFile, 'shop-images');
    }

    // Provision Wekan Board for Provider
    console.log(`📋 Provisioning Wekan Board for Provider: ${cleanMobile}`);
    const boardResult = await createProviderBoard(cleanMobile);

    const now = new Date();

    const newProvider = {
      name: name.trim(),
      mobile: cleanMobile,
      expertise, // Standardized slugs array
      serviceRadiusKm: Number(range) || 15,
      gstNumber: gstNumber ? gstNumber.trim() : null,
      shopImageUrl,
      status: 'active',
      address: address.trim(),
      pincode: pincode ? pincode.trim() : null,
      rating: body['rating'] ? parseFloat(body['rating']) : 5.0, // Default baseline for new verified partners
      totalReviews: 0,
      latitude: pLat,
      longitude: pLng,
      location: {
        type: 'Point',
        coordinates: [pLng, pLat] // Standard GeoJSON: [longitude, latitude]
      },
      wekanBoardId: boardResult.boardId,
      wekanLists: boardResult.lists,
      createdAt: now,
      updatedAt: now,
    };

    const result = await withDatabase(mongoUri, async (db) => {
      const collection = db.collection('service-providers');
      await collection.createIndex({ location: '2dsphere' });
      return await collection.insertOne(newProvider);
    });

    return c.json({
      success: true,
      message: 'Service Provider created successfully with standardized tags, Wekan board, and verified coordinates.',
      data: {
        _id: result.insertedId,
        ...newProvider
      }
    }, 201);

  } catch (error) {
    console.error('❌ Create Service Provider Controller Error:', error);
    return c.json({
      success: false,
      message: 'Internal Server Error',
      error: error.message
    }, 500);
  }
};

export const updateServiceProvider = async (c) => {
  try {
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) {
      body = await c.req.parseBody();
    }

    // 1. Resolve target provider mobile (Route Param > Header > Body)
    const mobileParam = c.req.param("mobile");
    const headerMobile = c.req.header("x-user-phone");
    const targetMobile = (mobileParam || headerMobile || body.mobile || "").trim();

    if (!targetMobile) {
      return c.json({
        success: false,
        message: "Provider mobile number is required to perform an update.",
      }, 400);
    }

    // 2. Extract allowed fields from payload
    const {
      name,
      shopName,
      email,
      address,
      pincode,
      servicePincodes,
      categories,
      isAvailable,
      operatingHours,
      gstNumber,
      upiId,
      profileImageUrl,
    } = body;

    const providerUpdates = {};

    if (name !== undefined) providerUpdates.name = String(name).trim();
    if (shopName !== undefined) providerUpdates.shopName = String(shopName).trim();
    if (email !== undefined) providerUpdates.email = String(email).trim().toLowerCase();
    if (address !== undefined) providerUpdates.address = typeof address === "string" ? address.trim() : address;
    if (pincode !== undefined) providerUpdates.pincode = String(pincode).trim();
    if (isAvailable !== undefined) providerUpdates.isAvailable = Boolean(isAvailable);
    if (operatingHours !== undefined) providerUpdates.operatingHours = String(operatingHours).trim();
    if (gstNumber !== undefined) providerUpdates.gstNumber = String(gstNumber).trim();
    if (upiId !== undefined) providerUpdates.upiId = String(upiId).trim();
    if (profileImageUrl !== undefined) providerUpdates.profileImageUrl = String(profileImageUrl).trim();

    if (Array.isArray(servicePincodes)) {
      providerUpdates.servicePincodes = servicePincodes.map((p) => String(p).trim()).filter(Boolean);
    }
    if (Array.isArray(categories)) {
      providerUpdates.categories = categories.map((cat) => String(cat).trim()).filter(Boolean);
    }

    if (Object.keys(providerUpdates).length === 0) {
      return c.json({
        success: false,
        message: "No valid fields provided for update.",
      }, 400);
    }

    providerUpdates.updatedAt = new Date();

    // 3. Database operations: Update provider doc & sync name to users doc
    const updatedProvider = await withDatabase(mongoUri, async (db) => {
      const providerCollection = db.collection("service-providers");
      const usersCollection = db.collection("users");

      // Update service-providers collection
      const providerResult = await providerCollection.findOneAndUpdate(
        { mobile: targetMobile },
        { $set: providerUpdates },
        { returnDocument: "after" }
      );

      if (!providerResult) {
        return null;
      }

      // Sync name to users collection if name was updated
      if (providerUpdates.name) {
        await usersCollection.updateOne(
          {
            $or: [
              { mobile: targetMobile },
              { "UserInfo.phoneNo": targetMobile },
            ],
          },
          {
            $set: {
              name: providerUpdates.name,
              "UserInfo.name": providerUpdates.name,
              updatedAt: new Date(),
            },
          }
        );
      }

      return providerResult;
    });

    if (!updatedProvider) {
      return c.json({
        success: false,
        message: `Service provider with mobile '${targetMobile}' not found.`,
      }, 404);
    }

    return c.json({
      success: true,
      message: "Provider profile and user name synced successfully.",
      data: updatedProvider,
    }, 200);

  } catch (error) {
    console.error("❌ Update Service Provider Error:", error);
    return c.json({
      success: false,
      message: "Failed to update service provider details.",
      error: error.message,
    }, 500);
  }
};



export const getProviderTickets = async (c) => {
  try {
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) { }

    const providerMobile = body.providerMobile || c.req.query('providerMobile') || c.req.query('mobile');

    if (!providerMobile) {
      return c.json({
        success: false,
        message: "providerMobile query param or body field is required."
      }, 400);
    }

    const tickets = await withDatabase(mongoUri, async (db) => {
      const wekanServiceCollection = db.collection("wekan-services");
      return await wekanServiceCollection
        .find({ assignedTo: providerMobile.trim() })
        .sort({ createdAt: -1 })
        .toArray();
    });

    return c.json({
      success: true,
      count: tickets.length,
      data: tickets
    }, 200);

  } catch (error) {
    console.error("❌ Get Provider Tickets Controller Error:", error);
    return c.json({
      success: false,
      message: "Failed to fetch provider tickets",
      error: error.message
    }, 500);
  }
};



export const addTicketBilling = async (c) => {
  try {
    // 1. Get Ticket MongoDB ID from route params
    const ticketMongoId = c.req.param("id");

    if (!ticketMongoId || !ObjectId.isValid(ticketMongoId)) {
      return c.json({
        success: false,
        message: "Invalid or missing ticket ID format."
      }, 400);
    }

    // 2. Parse dynamic billing payload from mobile request
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) {
      body = await c.req.parseBody();
    }

    // Accept either a nested billing object { billing: { ... } } or raw root key-values
    const billingData = body.billing || body;

    if (!billingData || Object.keys(billingData).length === 0) {
      return c.json({
        success: false,
        message: "Billing details payload cannot be empty."
      }, 400);
    }

    // 3. Update document in 'wekan-services' collection
    const updatedRecord = await withDatabase(mongoUri, async (db) => {
      const collection = db.collection("wekan-services");

      const result = await collection.findOneAndUpdate(
        { _id: new ObjectId(ticketMongoId) },
        {
          $set: {
            billing: billingData,
            updatedAt: new Date()
          }
        },
        { returnDocument: "after" }
      );

      return result;
    });

    if (!updatedRecord) {
      return c.json({
        success: false,
        message: "Ticket not found with the provided ID."
      }, 404);
    }

    return c.json({
      success: true,
      message: "Billing details attached and ticket marked as completed successfully.",
      data: updatedRecord
    }, 200);

  } catch (error) {
    console.error("❌ Add Ticket Billing Error:", error);
    return c.json({
      success: false,
      message: "Failed to save billing information.",
      error: error.message
    }, 500);
  }
};

export const submitTicketRating = async (c) => {
  try {
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) {
      body = await c.req.parseBody();
    }

    const { ticketId, reviewedBy, rating, feedback } = body;

    // 1. Validation
    if (!ticketId || !reviewedBy || rating === undefined) {
      return c.json({
        success: false,
        message: "Missing required fields: ticketId, reviewedBy (CUSTOMER/PROVIDER), and rating (1-5)."
      }, 400);
    }

    const numRating = Number(rating);
    if (isNaN(numRating) || numRating < 1 || numRating > 5) {
      return c.json({ success: false, message: "Rating must be a number between 1 and 5." }, 400);
    }

    const role = String(reviewedBy).trim().toUpperCase();
    if (!["CUSTOMER", "PROVIDER"].includes(role)) {
      return c.json({ success: false, message: "reviewedBy must be either 'CUSTOMER' or 'PROVIDER'." }, 400);
    }

    const ratingKey = role === "CUSTOMER" ? "ratings.byCustomer" : "ratings.byProvider";
    const now = new Date();

    const result = await withDatabase(mongoUri, async (db) => {
      const wekanServiceCollection = db.collection("wekan-services");
      const providerCollection = db.collection("service-providers");

      // 2. Fetch ticket to verify status
      const ticket = await wekanServiceCollection.findOne({ ticketId: ticketId.trim() });
      if (!ticket) {
        throw new Error(`Ticket '${ticketId}' not found.`);
      }

      if (ticket.status !== "COMPLETED") {
        throw new Error(`Ratings can only be submitted for COMPLETED tickets. Current status: ${ticket.status}`);
      }

      // Check for existing review
      if (ticket.ratings && ticket.ratings[role === "CUSTOMER" ? "byCustomer" : "byProvider"]) {
        throw new Error(`Rating already submitted by ${role.toLowerCase()} for this ticket.`);
      }

      // 3. Update the ticket with rating
      const updatedTicket = await wekanServiceCollection.findOneAndUpdate(
        { ticketId: ticketId.trim() },
        {
          $set: {
            [ratingKey]: {
              rating: numRating,
              feedback: (feedback || "").trim(),
              submittedAt: now
            },
            updatedAt: now
          }
        },
        { returnDocument: "after" }
      );

      // 4. If Customer rated the Provider, update Provider's aggregate average
      if (role === "CUSTOMER" && ticket.assignedTo) {
        const providerTickets = await wekanServiceCollection
          .find({
            assignedTo: ticket.assignedTo,
            "ratings.byCustomer.rating": { $exists: true }
          })
          .toArray();

        const totalReviews = providerTickets.length;
        const sumRatings = providerTickets.reduce((acc, curr) => acc + curr.ratings.byCustomer.rating, 0);
        const avgRating = Number((sumRatings / totalReviews).toFixed(1));

        await providerCollection.updateOne(
          { mobile: ticket.assignedTo },
          {
            $set: {
              "ratingSummary.averageRating": avgRating,
              "ratingSummary.totalReviews": totalReviews,
              updatedAt: now
            }
          }
        );
      }

      return updatedTicket;
    });

    return c.json({
      success: true,
      message: `Rating from ${role.toLowerCase()} submitted successfully.`,
      data: result
    }, 200);

  } catch (error) {
    console.error("❌ Rating Submission Error:", error);
    return c.json({
      success: false,
      message: error.message || "Failed to submit rating",
    }, 400);
  }
};


const STATUS_TO_WEKAN_LIST = {
  NEW: "New",
  ACCEPTED: "Accepted",
  REJECTED: "Rejected",
  CANCELED: "Canceled",
  CANCELLED: "Canceled", // Alias in case frontend sends double 'L'
  IN_PROGRESS: "In Progress",
  WAITING_FOR_PARTS: "Waiting for Parts",
  COMPLETED: "Completed",
};

const STATUS_NOTIFICATION_MAP = {
  ACCEPTED: {
    title: "Service Request Accepted! 🤝",
    body: (shop) => `${shop || "The service partner"} has accepted your repair booking.`,
  },
  REJECTED: {
    title: "Service Request Declined ❌",
    body: (shop) => `${shop || "The service partner"} could not accept your request at this time.`,
  },
  IN_PROGRESS: {
    title: "Repair In Progress 🔧",
    body: () => "Diagnosis complete. Repair work has begun on your appliance.",
  },
  WAITING_FOR_PARTS: {
    title: "Waiting for Spare Parts ⏳",
    body: () => "Repair work is temporarily paused while waiting for required spare parts.",
  },
  COMPLETED: {
    title: "Service Completed ✅",
    body: () => "Your appliance service is complete. Thank you for choosing Zhini!",
  },
  CANCELED: {
    title: "Service Canceled ❌",
    body: () => "Your service ticket has been canceled.",
  },
  CANCELLED: {
    title: "Service Canceled ❌",
    body: () => "Your service ticket has been canceled.",
  },
};

export const updateTicketStatus = async (c) => {
  try {
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) {
      body = await c.req.parseBody();
    }

    const { ticketId, newStatus } = body;

    if (!ticketId || !newStatus) {
      return c.json({
        success: false,
        message: "Missing required fields: ticketId and newStatus are required."
      }, 400);
    }

    const cleanTicketId = String(ticketId).trim();
    // Normalize spaces/hyphens to underscores so "Waiting for Parts" or "waiting_for_parts" both work
    const normalizedStatus = String(newStatus).trim().toUpperCase().replace(/[\s-]+/g, "_");
    const targetListName = STATUS_TO_WEKAN_LIST[normalizedStatus];

    if (!targetListName) {
      return c.json({
        success: false,
        message: `Invalid status '${newStatus}'. Allowed statuses: ${Object.keys(STATUS_TO_WEKAN_LIST).join(", ")}`
      }, 400);
    }

    // Standardize stored status to CANCELED if CANCELLED was passed
    const canonicalStatus = normalizedStatus === "CANCELLED" ? "CANCELED" : normalizedStatus;

    let customerMobile = null;
    let assignedProviderMobile = null;
    let providerShopName = "";

    const updatedTicket = await withDatabase(mongoUri, async (db) => {
      const wekanServiceCollection = db.collection("wekan-services");
      const providerCollection = db.collection("service-providers");

      // 1. Fetch current ticket document from MongoDB
      const ticket = await wekanServiceCollection.findOne({ ticketId: cleanTicketId });
      if (!ticket) {
        throw new Error(`Ticket '${cleanTicketId}' not found in database.`);
      }

      customerMobile = ticket.customerDetails?.phone;
      assignedProviderMobile = ticket.assignedTo;

      let { boardId, cardId, listId: currentListId } = ticket.wekan;

      // 2. Fetch Provider details to resolve list ID mapping and shop name
      const provider = await providerCollection.findOne({ mobile: assignedProviderMobile });
      providerShopName = provider?.shopName || provider?.name || "";
      let newListId = provider?.wekanLists?.[targetListName];

      // Fallback: If list mapping is missing on provider doc, provision and persist to DB
      if (!newListId) {
        const boardResult = await createProviderBoard(assignedProviderMobile);
        boardId = boardResult.boardId;
        newListId = boardResult.lists[targetListName];

        if (provider) {
          await providerCollection.updateOne(
            { mobile: assignedProviderMobile },
            {
              $set: {
                wekanBoardId: boardId,
                wekanLists: boardResult.lists,
                updatedAt: new Date(),
              },
            }
          );
        }
      }

      if (!newListId) {
        throw new Error(`Target list '${targetListName}' could not be resolved on Wekan Board ${boardId}`);
      }

      // 3. Move card to the new list in Wekan
      await moveCardToList(boardId, currentListId, cardId, newListId);

      // 4. Update status and list context in MongoDB
      const rawResult = await wekanServiceCollection.findOneAndUpdate(
        { ticketId: cleanTicketId },
        {
          $set: {
            status: canonicalStatus,
            "wekan.boardId": boardId,
            "wekan.listId": newListId,
            updatedAt: new Date()
          }
        },
        { returnDocument: "after" }
      );

      return rawResult?.value !== undefined ? rawResult.value : rawResult;
    });

    // 5. Non-blocking push notification dispatch to Customer
    const statusMeta = STATUS_NOTIFICATION_MAP[canonicalStatus];
    if (statusMeta && customerMobile) {
      notifyUserByMobile(String(customerMobile).trim(), {
        title: statusMeta.title,
        body: statusMeta.body(providerShopName),
        data: {
          type: "TICKET_STATUS_UPDATE",
          ticketId: cleanTicketId,
          status: canonicalStatus,
        },
      })
        .then(() => console.log(`📲 [FCM Dispatched] Status '${canonicalStatus}' alert sent to customer: ${customerMobile}`))
        .catch((err) => console.error("⚠️ Customer FCM Dispatch Error:", err.message));
    }

    return c.json({
      success: true,
      message: `Ticket ${cleanTicketId} updated to '${canonicalStatus}' successfully.`,
      data: updatedTicket
    }, 200);

  } catch (error) {
    console.error("❌ Update Ticket Status Controller Error:", error);
    return c.json({
      success: false,
      message: "Failed to update ticket status",
      error: error.message
    }, 500);
  }
};

export const rejectServiceTicket = async (c) => {
  try {
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) {
      body = await c.req.parseBody().catch(() => ({}));
    }

    const { ticketId, rejectedBy, reason } = body;

    if (!ticketId || !rejectedBy) {
      return c.json({
        success: false,
        message: "Missing required fields: ticketId and rejectedBy ('PROVIDER' or 'CUSTOMER') are required.",
      }, 400);
    }

    const cleanTicketId = String(ticketId).trim();
    const actorRole = String(rejectedBy).trim().toUpperCase();

    if (actorRole !== "PROVIDER" && actorRole !== "CUSTOMER") {
      return c.json({
        success: false,
        message: "Invalid 'rejectedBy' value. Must be either 'PROVIDER' or 'CUSTOMER'.",
      }, 400);
    }

    const cleanReason = reason ? String(reason).trim() : "No reason provided";
    const isProviderReject = actorRole === "PROVIDER";

    // Provider -> "Rejected" list | Customer -> "Canceled" list
    const targetListName = isProviderReject ? "Rejected" : "Canceled";
    const finalStatus = isProviderReject ? "REJECTED" : "CANCELED";

    let notificationTargetMobile = null;
    let notificationPayload = null;

    const result = await withDatabase(mongoUri, async (db) => {
      const wekanServiceCollection = db.collection("wekan-services");
      const providerCollection = db.collection("service-providers");
      const rejectedServicesCollection = db.collection("rejected-services");

      // 1. Fetch active ticket
      const ticket = await wekanServiceCollection.findOne({ ticketId: cleanTicketId });
      if (!ticket) {
        throw new Error(`Ticket '${cleanTicketId}' not found.`);
      }

      if (ticket.status === "REJECTED" || ticket.status === "CANCELED" || ticket.status === "COMPLETED") {
        throw new Error(`Ticket '${cleanTicketId}' is already closed with status '${ticket.status}'.`);
      }

      const customerName = ticket.customerDetails?.name || "Customer";
      const customerMobile = String(ticket.customerDetails?.phone || "").trim();
      const providerMobile = String(ticket.assignedTo || "").trim();

      // 2. Fetch provider for Wekan list mapping & shop name
      const provider = await providerCollection.findOne({ mobile: providerMobile });
      const providerName = provider?.shopName || provider?.name || "Service Provider";

      const { boardId, cardId, listId: currentListId } = ticket.wekan || {};
      const targetListId = provider?.wekanLists?.[targetListName];

      if (!boardId || !cardId || !targetListId) {
        throw new Error(`Missing Wekan mapping for board '${boardId}' or list '${targetListName}'.`);
      }

      // 3. Move Wekan card to "Rejected" or "Canceled"
      await moveCardToList(boardId, currentListId, cardId, targetListId);

      const rejectedAt = new Date();

      // 4. Build directional audit record for 'rejected-services'
      const rejectedByInfo = isProviderReject
        ? { role: "PROVIDER", mobile: providerMobile, name: providerName }
        : { role: "CUSTOMER", mobile: customerMobile, name: customerName };

      const rejectedTargetInfo = isProviderReject
        ? { role: "CUSTOMER", mobile: customerMobile, name: customerName }
        : { role: "PROVIDER", mobile: providerMobile, name: providerName };

      const rejectionArchiveDoc = {
        ticketId: cleanTicketId,
        homeId: ticket.homeId || null,
        homeIdStr: ticket.homeIdStr || null,
        status: finalStatus,
        rejectedBy: rejectedByInfo,
        rejectedTarget: rejectedTargetInfo,
        reason: cleanReason,
        customerDetails: ticket.customerDetails,
        serviceDetails: ticket.serviceDetails,
        wekan: {
          boardId,
          cardId,
          previousListId: currentListId,
          listId: targetListId,
        },
        rejectedAt,
      };

      await rejectedServicesCollection.insertOne(rejectionArchiveDoc);

      // 5. Preserve history in 'wekan-services' with updated status & rejection metadata
      const rawUpdated = await wekanServiceCollection.findOneAndUpdate(
        { ticketId: cleanTicketId },
        {
          $set: {
            status: finalStatus,
            "wekan.listId": targetListId,
            rejectionDetails: {
              rejectedBy: actorRole,
              reason: cleanReason,
              rejectedAt,
            },
            updatedAt: rejectedAt,
          },
        },
        { returnDocument: "after" }
      );

      // 6. Prepare FCM notification for the opposite party
      if (isProviderReject && customerMobile) {
        notificationTargetMobile = customerMobile;
        notificationPayload = {
          title: "Service Request Declined ❌",
          body: `${providerName} could not accept your request${reason ? `: ${cleanReason}` : "."}`,
          data: {
            type: "TICKET_REJECTED",
            ticketId: cleanTicketId,
            status: finalStatus,
          },
        };
      } else if (!isProviderReject && providerMobile) {
        notificationTargetMobile = providerMobile;
        notificationPayload = {
          title: "Service Request Canceled ❌",
          body: `${customerName} canceled their service request${reason ? `: ${cleanReason}` : "."}`,
          data: {
            type: "TICKET_CANCELED",
            ticketId: cleanTicketId,
            status: finalStatus,
          },
        };
      }

      return {
        ticket: rawUpdated?.value !== undefined ? rawUpdated.value : rawUpdated,
        rejectionRecord: rejectionArchiveDoc,
      };
    });

    // 7. Non-blocking push notification dispatch
    if (notificationTargetMobile && notificationPayload) {
      notifyUserByMobile(notificationTargetMobile, notificationPayload)
        .then(() => console.log(`📲 [FCM Dispatched] '${finalStatus}' alert sent to ${notificationTargetMobile}`))
        .catch((err) => console.error("⚠️ Rejection FCM Dispatch Error:", err.message));
    }

    return c.json({
      success: true,
      message: `Ticket ${cleanTicketId} marked as ${finalStatus} and archived in rejected-services.`,
      data: result,
    }, 200);

  } catch (error) {
    console.error("❌ Reject Service Ticket Controller Error:", error);
    return c.json({
      success: false,
      message: "Failed to process ticket rejection",
      error: error.message,
    }, 500);
  }
};



export const createServiceTicket = async (c) => {
  try {
    let body = {};
    try {
      body = await c.req.json();
    } catch (_) {
      body = await c.req.parseBody().catch(() => ({}));
    }

    const customerName = body.customerName || body.customer_name;
    const custNumber = body.cust_number || body.customerPhone || body.mobile;
    const address = body.address;
    const description = body.description || body.notes || "Service Request";
    const providerMobile = body.providerMobile;
    const homeId = body.homeId || body.home_id || null;

    // Optional coordinates if sent directly in request payload
    const rawLat = body.lat ?? body.latitude ?? body.location?.lat ?? null;
    const rawLng = body.lng ?? body.longitude ?? body.location?.lng ?? null;

    const rawAvailableTime = body.availableTime || body.preferredTime || body.timeSlot;
    const availableTime = rawAvailableTime ? String(rawAvailableTime).trim() : "Flexible / Not specified";

    if (!customerName || !custNumber || !address || !providerMobile) {
      return c.json({
        success: false,
        message: "Missing required fields: customerName, cust_number, address, and providerMobile are required.",
      }, 400);
    }

    const cleanProviderMobile = String(providerMobile).trim();
    const cleanCustomerMobile = String(custNumber).trim();
    const cleanCustomerName = String(customerName).trim();
    const cleanAddress = String(address).trim();
    const cleanDescription = String(description).trim();

    // Standardize homeId format
    let targetHomeObjectId = null;
    let targetHomeIdStr = null;

    if (homeId && ObjectId.isValid(String(homeId).trim())) {
      targetHomeObjectId = new ObjectId(String(homeId).trim());
      targetHomeIdStr = targetHomeObjectId.toString();
    } else if (homeId) {
      targetHomeIdStr = String(homeId).trim();
    }

    // Helper to extract lat/lng regardless of schema shape (flat fields or GeoJSON)
    const extractCoordinates = (homeDoc) => {
      if (!homeDoc) return { lat: null, lng: null };

      const lat =
        homeDoc.lat ??
        homeDoc.latitude ??
        homeDoc.location?.lat ??
        homeDoc.location?.latitude ??
        (Array.isArray(homeDoc.location?.coordinates) ? homeDoc.location.coordinates[1] : null);

      const lng =
        homeDoc.lng ??
        homeDoc.longitude ??
        homeDoc.location?.lng ??
        homeDoc.location?.longitude ??
        (Array.isArray(homeDoc.location?.coordinates) ? homeDoc.location.coordinates[0] : null);

      return {
        lat: lat !== null && lat !== undefined && lat !== "" ? Number(lat) : null,
        lng: lng !== null && lng !== undefined && lng !== "" ? Number(lng) : null,
      };
    };

    const ticketResult = await withDatabase(mongoUri, async (db) => {
      const providerCollection = db.collection("service-providers");
      const wekanServiceCollection = db.collection("wekan-services");
      const homesCollection = db.collection("homes");

      // Fetch Home document to resolve homeId and/or coordinates
      let foundHome = null;

      if (targetHomeObjectId) {
        foundHome = await homesCollection.findOne({ _id: targetHomeObjectId });
      } else if (targetHomeIdStr) {
        foundHome = await homesCollection.findOne({
          $or: [{ _id: targetHomeIdStr }, { homeId: targetHomeIdStr }],
        });
      }

      if (!foundHome && cleanAddress) {
        foundHome = await homesCollection.findOne({
          $or: [
            { address: cleanAddress },
            { mobile: cleanCustomerMobile },
          ],
        });
        if (foundHome) {
          targetHomeObjectId = foundHome._id;
          targetHomeIdStr = foundHome._id.toString();
        }
      }

      // Resolve coordinates: prefer explicit payload values, fallback to homes collection
      const homeCoords = extractCoordinates(foundHome);
      const finalLat = rawLat !== null && rawLat !== "" ? Number(rawLat) : homeCoords.lat;
      const finalLng = rawLng !== null && rawLng !== "" ? Number(rawLng) : homeCoords.lng;

      // 1. Fetch Provider record to get board context
      let provider = await providerCollection.findOne({ mobile: cleanProviderMobile });

      let boardId = provider?.wekanBoardId;
      let newListId = provider?.wekanLists?.["New"];

      // 2. Fallback: If board or list mapping is missing, provision new board and sync back
      if (!boardId || !newListId) {
        console.warn(`⚠️ Board info missing for provider '${cleanProviderMobile}'. Provisioning now...`);
        const boardResult = await createProviderBoard(cleanProviderMobile);
        boardId = boardResult.boardId;
        newListId = boardResult.lists["New"];

        if (provider) {
          await providerCollection.updateOne(
            { mobile: cleanProviderMobile },
            {
              $set: {
                wekanBoardId: boardId,
                wekanLists: boardResult.lists,
                updatedAt: new Date(),
              },
            }
          );
        }
      }

      // 3. Format details and create card in Wekan
      const hasCoords = finalLat !== null && finalLng !== null && !Number.isNaN(finalLat) && !Number.isNaN(finalLng);
      const mapLine = hasCoords ? `\nLocation: https://maps.google.com/?q=${finalLat},${finalLng}` : "";

      const cardTitle = `Ticket: ${cleanCustomerName} (${cleanCustomerMobile})`;
      const cardDescription = `Home ID: ${targetHomeIdStr || "N/A"}\nCustomer Name: ${cleanCustomerName}\nCustomer Phone: ${cleanCustomerMobile}\nAddress: ${cleanAddress}${mapLine}\nAvailable Time: ${availableTime}\nDescription: ${cleanDescription}`;

      const cardId = await createServiceCard(boardId, newListId, {
        title: cardTitle,
        description: cardDescription,
        customerPhone: cleanCustomerMobile,
      });

      // 4. Save ticket document with explicit homeId anchors & coordinates
      const ticketRecord = {
        ticketId: `TICK-${Date.now()}`,
        homeId: targetHomeObjectId || targetHomeIdStr || null,
        homeIdStr: targetHomeIdStr || null,
        assignedTo: cleanProviderMobile,
        customerDetails: {
          name: cleanCustomerName,
          phone: cleanCustomerMobile,
          address: cleanAddress,
          lat: !Number.isNaN(finalLat) ? finalLat : null,
          lng: !Number.isNaN(finalLng) ? finalLng : null,
        },
        serviceDetails: {
          description: cleanDescription,
          availableTime: availableTime,
        },
        wekan: {
          boardId: boardId,
          cardId: cardId,
          listId: newListId,
        },
        status: "NEW",
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      await wekanServiceCollection.insertOne(ticketRecord);
      return ticketRecord;
    });

    // 5. Non-blocking push notification dispatch to Provider
    notifyUserByMobile(cleanProviderMobile, {
      title: "New Service Request! 🛠️",
      body: `${cleanCustomerName} requested a service at ${cleanAddress}.`,
      data: {
        type: "SERVICE_TICKET",
        ticketId: ticketResult.ticketId,
        homeId: targetHomeIdStr || "",
        customerName: cleanCustomerName,
        customerPhone: cleanCustomerMobile,
        lat: ticketResult.customerDetails.lat !== null ? String(ticketResult.customerDetails.lat) : "",
        lng: ticketResult.customerDetails.lng !== null ? String(ticketResult.customerDetails.lng) : "",
      },
    })
      .then(() => console.log(`📲 [FCM Dispatched] Alert sent to provider: ${cleanProviderMobile}`))
      .catch((err) => console.error("⚠️ Background Provider FCM Dispatch failed:", err.message));

    return c.json({
      success: true,
      message: "Ticket created and assigned to service provider.",
      data: ticketResult,
    }, 201);

  } catch (error) {
    console.error("❌ Create Service Ticket Controller Error:", error);

    return c.json({
      success: false,
      message: "Failed to create service ticket",
      error: error.message,
    }, 500);
  }
};

export const getHomeServiceHistory = async (c) => {
  try {
    const phoneParam = c.req.param("phone") || c.req.query("phone");
    const rawHomeId = c.req.param("homeId") || c.req.query("homeId");

    if (!phoneParam) {
      return c.json({
        success: false,
        message: "Customer phone number is required."
      }, 400);
    }

    const cleanPhone = phoneParam.trim();
    const numMobile = Number(cleanPhone);
    const cleanHomeId = rawHomeId ? String(rawHomeId).trim() : null;

    const tickets = await withDatabase(mongoUri, async (db) => {
      const usersCol = db.collection("users");
      const homesCol = db.collection("homes");
      const ticketsCol = db.collection("wekan-services");

      // 1. Locate User Document
      const user = await usersCol.findOne({
        $or: [
          { mobile: cleanPhone },
          { mobile: isNaN(numMobile) ? cleanPhone : numMobile }
        ]
      });

      const userObjectId = user?._id || null;
      const userStringId = user?._id ? user._id.toString() : null;

      // 2. Resolve Target Home(s)
      let targetHomes = [];

      if (cleanHomeId) {
        // Specific house selected
        const homeFilter = {
          $and: [
            {
              $or: [
                ...(ObjectId.isValid(cleanHomeId) ? [{ _id: new ObjectId(cleanHomeId) }] : []),
                { _id: cleanHomeId },
                { homeId: cleanHomeId }
              ]
            },
            {
              $or: [
                { mobile: cleanPhone },
                ...(userObjectId ? [
                  { ownerId: userObjectId },
                  { ownerId: userStringId },
                  { userId: userObjectId },
                  { members: userObjectId },
                  { members: userStringId },
                  { memberIds: userObjectId },
                  { memberIds: userStringId }
                ] : [])
              ]
            }
          ]
        };

        const singleHome = await homesCol.findOne(homeFilter);

        if (!singleHome) {
          throw new Error("HOME_NOT_FOUND_OR_FORBIDDEN");
        }
        targetHomes = [singleHome];
      } else {
        // Fallback: Fetch all houses linked to the user
        const homeQueryFilters = [{ mobile: cleanPhone }];
        if (userObjectId) {
          homeQueryFilters.push(
            { ownerId: userObjectId },
            { ownerId: userStringId },
            { userId: userObjectId },
            { members: userObjectId },
            { members: userStringId },
            { memberIds: userObjectId },
            { memberIds: userStringId }
          );
        }
        targetHomes = await homesCol.find({ $or: homeQueryFilters }).toArray();
      }

      if (targetHomes.length === 0) {
        return [];
      }

      // 3. Collect Target Home Identifiers
      const homeObjectIds = [];
      const homeStringIds = [];
      const memberUserIds = new Set();
      const memberPhones = new Set([cleanPhone]);
      const homeAddresses = [];

      targetHomes.forEach((home) => {
        if (home._id) {
          homeObjectIds.push(home._id);
          homeStringIds.push(home._id.toString());
        }
        if (home.homeId) {
          homeStringIds.push(String(home.homeId));
        }
        if (home.address) {
          homeAddresses.push(home.address.trim());
        }

        if (home.ownerId) memberUserIds.add(home.ownerId.toString());
        if (home.userId) memberUserIds.add(home.userId.toString());

        const membersList = [...(home.members || []), ...(home.memberIds || [])];
        membersList.forEach((mId) => {
          if (mId) memberUserIds.add(mId.toString());
        });

        if (home.mobile) memberPhones.add(String(home.mobile).trim());
      });

      // Fetch phone numbers of household members for this target house
      if (memberUserIds.size > 0) {
        const objectIds = Array.from(memberUserIds)
          .filter((id) => ObjectId.isValid(id))
          .map((id) => new ObjectId(id));

        const coMembers = await usersCol.find({ _id: { $in: objectIds } }).toArray();
        coMembers.forEach((m) => {
          if (m.mobile) memberPhones.add(String(m.mobile).trim());
        });
      }

      const allMemberPhones = Array.from(memberPhones);
      const allHomeIds = [...homeObjectIds, ...homeStringIds];

      // 4. Construct Query: New tickets (with homeId) + Legacy tickets (phone + address fallback)
      const ticketOrConditions = [
        { homeId: { $in: allHomeIds } },
        { homeIdStr: { $in: homeStringIds } }
      ];

      // For older tickets that don't have homeId saved:
      if (homeAddresses.length > 0) {
        ticketOrConditions.push({
          $and: [
            { "customerDetails.phone": { $in: allMemberPhones } },
            { "customerDetails.address": { $in: homeAddresses } }
          ]
        });
      } else {
        ticketOrConditions.push({
          "customerDetails.phone": { $in: allMemberPhones }
        });
      }

      const records = await ticketsCol
        .find({ $or: ticketOrConditions })
        .sort({ createdAt: -1 })
        .toArray();

      return records;
    });

    return c.json({
      success: true,
      message: cleanHomeId
        ? "Selected home service history retrieved successfully."
        : "Household service history retrieved successfully.",
      count: tickets.length,
      data: tickets
    }, 200);

  } catch (error) {
    console.error("❌ Get Home Service History Error:", error);

    if (error.message === "HOME_NOT_FOUND_OR_FORBIDDEN") {
      return c.json({
        success: false,
        message: "Home record not found or you do not have permission to view its history."
      }, 403);
    }

    return c.json({
      success: false,
      message: "Failed to retrieve household service history.",
      error: error.message
    }, 500);
  }
};

