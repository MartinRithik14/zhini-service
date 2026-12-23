import 'dotenv/config';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { requireAuth } from "./src/middleware/authMiddleware.js";
import { rateLimiter } from "./src/middleware/rateLimiter.js";
import { initializeApp, cert, applicationDefault, getApps } from 'firebase-admin/app';
import { startQueueRunner } from "./src/controllers/queueController.js";
import { metricsMiddleware } from "./src/middleware/metrics.js";
import { ensureAuditLogIndexes } from "./src/utils/auditLogger.js";
import { auditHttpMiddleware } from "./src/middleware/audit.middleware.js";
import { withDatabase } from './src/utils/config.js';
import fs from 'fs';

// 🔑 DYNAMIC SERVICE ACCOUNT INITIALIZATION
let firebaseCredential;
let detectedProjectId;

try {
  let rawKey = null;

  if (fs.existsSync('./firebase-key.json')) {
    rawKey = fs.readFileSync('./firebase-key.json', 'utf8');
    console.log("🔑 Using Root Service Account Key File (firebase-key.json).");
  } else if (fs.existsSync('/app/firebase-key.json')) {
    rawKey = fs.readFileSync('/app/firebase-key.json', 'utf8');
    console.log("🔑 Using Docker Service Account Key File (/app/firebase-key.json).");
  }

  if (rawKey) {
    const parsedKey = JSON.parse(rawKey);
    firebaseCredential = cert(parsedKey);
    detectedProjectId = parsedKey.project_id;
  } else {
    firebaseCredential = applicationDefault();
    console.log("☁️ Falling back to Workload Identity Federation.");
  }
} catch (err) {
  console.error("⚠️ Error loading Firebase credentials:", err.message);
  firebaseCredential = applicationDefault();
}

// 🎯 Initialize Firebase Admin with dynamic credentials and project ID
if (!getApps().length) {
  initializeApp({
    credential: firebaseCredential,
    ...(detectedProjectId ? { projectId: detectedProjectId } : {})
  });
  console.log(`✅ Firebase Admin initialized for project: ${detectedProjectId || 'Default'}`);
}

import productRouter from './src/routes/productRoutes.js';
import serviceRouter from './src/routes/serviceRoutes.js';
import crashRouter from './src/routes/crashRoutes.js';
import metricsRoute from './src/routes/metricsRoute.js';
import rentalRoutes from './src/routes/rentalRoutes.js';



const app = new Hono();

// 1. CORS first to handle preflight headers
app.use('*', cors());
ensureAuditLogIndexes();
// 2. Health check (kept open for monitoring checks)
app.get('/', (c) => c.json({ status: 'ok', message: 'ZHINI API Livee' }));

// 3. Prometheus Metrics Middleware (observes duration & counts requests)
app.use("*", metricsMiddleware);
app.use("*", auditHttpMiddleware);

// 4. Mount Prometheus Scraping Endpoint (Before rate limiter & auth)
app.route("/metrics", metricsRoute);

// 🛑 5. Global Rate Limiter: Protects subsequent API routes
app.use('*', rateLimiter);

// 🛡️ 6. Global Auth Gatekeeper Middleware
app.use("*", async (c, next) => {
  const path = c.req.path;
  const method = c.req.method;

  // Exact public endpoints permitted without internal session headers:
  const isMetrics = (path === '/metrics' || path === '/metrics/') && method === 'GET';
  const isCrashLogger = (path === '/crash/add' || path.startsWith('/crash')) && method === 'POST';
  const userOnboardEndpoint = (path === '/product/home' || path === '/product/home/') && method === 'POST';
  const userSessionEndpoint = (path === '/product/session' || path === '/product/session/') && method === 'POST';
  const razorpayWebhookEndpoint = (path === '/rental/webhook' || path === '/rental/webhook/') && method === 'POST';
  if (isMetrics || isCrashLogger || userOnboardEndpoint || userSessionEndpoint || razorpayWebhookEndpoint) {
    return next();
  }

  // Enforce MongoDB session verification on everything else
  return requireAuth(c, next);
});

// Run once on server startup to ensure required MongoDB indexes exist
const ensureIndexes = async () => {
  try {
    await withDatabase(process.env.MONGODB_URI, async (db) => {
      await db.collection("rental-products").createIndex({ location: "2dsphere" });
    });
    console.log("✅ MongoDB indexes ready (rental-products.location 2dsphere)");
  } catch (err) {
    console.error("❌ Failed to initialize MongoDB indexes:", err.message);
  }
};

// Trigger once when app starts
ensureIndexes();

// Modular Routes
app.route('/product', productRouter);
app.route('/service', serviceRouter);
app.route('/crash', crashRouter);
app.route('/rental', rentalRoutes);
// Prevent socket drops on missing routes
app.notFound((c) => {
  return c.json({ success: false, message: `Route not found: ${c.req.url}` }, 404);
});

// Prevent socket drops on unhandled exceptions
app.onError((err, c) => {
  console.error('Unhandled Server Error:', err);
  return c.json({ success: false, message: err.message || 'Internal Server Error' }, 500);
});

const port = Number(process.env.PORT) || 5000;



serve({
  fetch: app.fetch,
  port,
  hostname: '0.0.0.0'
}, (info) => {
  console.log(`🚀 ZHINI Backend Live on 0.0.0.0:${info.port}`);
});

startQueueRunner();