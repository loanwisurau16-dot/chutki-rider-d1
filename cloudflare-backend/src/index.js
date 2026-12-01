/**
 * Chutki Rider — Cloudflare Workers + D1 Backend API
 *
 * Security design:
 * - Passwords hashed with PBKDF2-SHA256 (100,000 iterations, random 16-byte salt)
 * - Stateless HMAC-SHA256 JWT signed with env.JWT_SECRET (never hardcoded)
 * - Parameterized D1 prepared statements everywhere (zero SQL interpolation)
 * - Authenticated rider identity derived strictly from verified JWT sub claim
 */

const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const MAX_BODY_BYTES = 2_500_000; // allows base64 KYC/delivery photos safely while bounding payload size
const PBKDF2_ITERATIONS = 100_000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = buildCorsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const method = request.method.toUpperCase();

      if (method === "GET" && (path === "/" || path === "/api/health")) {
        return jsonResponse(
          { ok: true, service: "chutki-rider-api", timestamp: Date.now() },
          200,
          corsHeaders
        );
      }

      if (!env.DB) {
        return jsonResponse({ error: "D1 database binding DB is not configured." }, 500, corsHeaders);
      }

      // Public endpoints
      if (method === "GET" && path === "/api/public/settings") {
        const data = await loadPublicSettings(env.DB);
        return jsonResponse(data, 200, corsHeaders);
      }

      if (method === "POST" && path === "/api/auth/login") {
        return await handleLogin(request, env, corsHeaders);
      }

      if (method === "POST" && path === "/api/auth/register") {
        return await handleRegister(request, env, corsHeaders);
      }

      if (method === "POST" && path === "/api/auth/forgot-password") {
        return await handleForgotPassword(request, env, corsHeaders);
      }

      if (method === "GET" && path === "/api/auth/lookup-phone") {
        return await handleLookupPhone(url, env, corsHeaders);
      }

      // Authenticated endpoints — require valid Bearer JWT
      const auth = await authenticateRequest(request, env);
      if (!auth) {
        return jsonResponse({ error: "Unauthorized. Please sign in again." }, 401, corsHeaders);
      }

      if (method === "POST" && path === "/api/auth/logout") {
        await env.DB.prepare(
          "UPDATE riders SET online = 0, shift_started_at = 0, last_seen = ? WHERE uid = ?"
        )
          .bind(Date.now(), auth.uid)
          .run();
        return jsonResponse({ ok: true }, 200, corsHeaders);
      }

      if (method === "GET" && path === "/api/rider/sync") {
        const snapshot = await loadRiderSyncSnapshot(env.DB, auth.uid);
        if (!snapshot.rider) {
          return jsonResponse({ error: "Rider account not found." }, 401, corsHeaders);
        }
        return jsonResponse(snapshot, 200, corsHeaders);
      }

      if (method === "POST" && path === "/api/rider/agreements/accept") {
        return await handleAcceptAgreements(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/rider/duty") {
        return await handleDutyToggle(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/rider/kyc") {
        return await handleKycSubmit(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/rider/location") {
        return await handleRiderLocation(request, env, auth, corsHeaders);
      }

      if (method === "PUT" && path === "/api/rider/profile") {
        return await handleUpdateProfile(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/orders/accept") {
        return await handleOrdersAccept(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/orders/pass") {
        return await handleOrdersPass(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/orders/start-transit") {
        return await handleStartTransit(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/orders/complete") {
        return await handleCompleteDelivery(request, env, auth, corsHeaders);
      }

      const orderLocMatch = path.match(/^\/api\/orders\/([^/]+)\/location$/);
      if (method === "POST" && orderLocMatch) {
        const orderId = decodeURIComponent(orderLocMatch[1]);
        return await handleOrderLocation(request, env, auth, orderId, corsHeaders);
      }

      const pickupVerifyMatch = path.match(/^\/api\/orders\/([^/]+)\/pickup-verify$/);
      if (method === "POST" && pickupVerifyMatch) {
        const orderId = decodeURIComponent(pickupVerifyMatch[1]);
        return await handlePickupVerify(request, env, auth, orderId, corsHeaders);
      }

      if (method === "POST" && path === "/api/emergencies") {
        return await handleEmergencySubmit(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/payouts") {
        return await handlePayoutSubmit(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/settlements") {
        return await handleSettlementSubmit(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/feedbacks") {
        return await handleFeedbackSubmit(request, env, auth, corsHeaders);
      }

      if (method === "POST" && path === "/api/security-logs") {
        return await handleSecurityLogSubmit(request, env, auth, corsHeaders);
      }

      return jsonResponse({ error: "Not found" }, 404, corsHeaders);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonResponse({ error: err.message }, err.status, corsHeaders);
      }
      console.error("Unhandled worker error:", err);
      return jsonResponse({ error: "Internal server error" }, 500, corsHeaders);
    }
  },
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function buildCorsHeaders(request, env) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const origin = request.headers.get("Origin");
  if (!origin) return headers;

  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
    headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
  }
  return headers;
}

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), { status, headers });
}

async function readJsonBody(request) {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "Request payload too large.");
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new HttpError(413, "Request payload too large.");
  }
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "JSON object body required.");
    }
    return parsed;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "Malformed JSON payload.");
  }
}

function cleanText(val, maxLen = 200) {
  return String(val ?? "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, maxLen);
}

function normalizePhone(val) {
  const digits = String(val ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function isValidIndianMobile(phone) {
  return /^[6-9]\d{9}$/.test(phone);
}

function isValidUpi(upi) {
  return /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/.test(upi);
}

function finiteNumber(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function generateId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// Crypto: Password Hashing (PBKDF2-SHA256) & Stateless JWT (HMAC-SHA256)
// ---------------------------------------------------------------------------

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(str) {
  const base64 = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    keyMaterial,
    256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToBase64Url(salt)}$${bytesToBase64Url(new Uint8Array(bits))}`;
}

async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 500_000) return false;
  const salt = base64UrlToBytes(parts[2]);
  const expected = base64UrlToBytes(parts[3]);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    256
  );
  return constantTimeEqual(new Uint8Array(bits), expected);
}

async function getHmacKey(secret) {
  if (!secret || String(secret).length < 16) {
    throw new HttpError(500, "Server authentication secret is not configured.");
  }
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function signJwt(payload, secret) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const body = { ...payload, iat: nowSec, exp: nowSec + TOKEN_TTL_SECONDS };
  const enc = new TextEncoder();
  const h64 = bytesToBase64Url(enc.encode(JSON.stringify(header)));
  const b64 = bytesToBase64Url(enc.encode(JSON.stringify(body)));
  const signingInput = `${h64}.${b64}`;
  const key = await getHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(signingInput));
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

async function verifyJwt(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const [h64, b64, s64] = parts;
  const signingInput = `${h64}.${b64}`;
  const key = await getHmacKey(secret);
  const expectedSig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput))
  );
  let providedSig;
  try {
    providedSig = base64UrlToBytes(s64);
  } catch {
    return null;
  }
  if (!constantTimeEqual(expectedSig, providedSig)) return null;

  try {
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(b64)));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.sub || typeof payload.exp !== "number" || payload.exp <= nowSec) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

async function authenticateRequest(request, env) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  if (!token) return null;
  const payload = await verifyJwt(token, env.JWT_SECRET);
  if (!payload) return null;
  return { uid: String(payload.sub), email: String(payload.email || "") };
}

// ---------------------------------------------------------------------------
// Auth Handlers
// ---------------------------------------------------------------------------

async function handleLogin(request, env, corsHeaders) {
  const body = await readJsonBody(request);
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!isValidEmail(email) || password.length < 6) {
    throw new HttpError(400, "Valid email and password are required.");
  }

  const rider = await env.DB.prepare(
    "SELECT uid, name, email, password_hash FROM riders WHERE lower(email) = ? LIMIT 1"
  )
    .bind(email)
    .first();

  if (!rider || !(await verifyPassword(password, rider.password_hash))) {
    throw new HttpError(401, "Incorrect email or password.");
  }

  const token = await signJwt({ sub: rider.uid, email: rider.email }, env.JWT_SECRET);
  return jsonResponse(
    {
      token,
      user: { uid: rider.uid, email: rider.email, name: rider.name },
    },
    200,
    corsHeaders
  );
}

async function handleRegister(request, env, corsHeaders) {
  const body = await readJsonBody(request);
  const name = cleanText(body.name, 80);
  const email = String(body.email || "").trim().toLowerCase();
  const phone = normalizePhone(body.phone);
  const upiId = cleanText(body.upiId, 100);
  const vehicle = cleanText(body.vehicle, 120);
  const password = String(body.password || "");

  if (name.length < 2) throw new HttpError(400, "Rider full name is required.");
  if (!isValidEmail(email)) throw new HttpError(400, "Valid email address is required.");
  if (!isValidIndianMobile(phone)) throw new HttpError(400, "Valid 10-digit Indian mobile number is required.");
  if (!isValidUpi(upiId)) throw new HttpError(400, "Valid UPI ID is required.");
  if (vehicle.length < 3) throw new HttpError(400, "Vehicle details are required.");
  if (password.length < 6 || password.length > 128) {
    throw new HttpError(400, "Password must be at least 6 characters.");
  }
  if (!body.agreementAccepted || !body.privacyPolicyAccepted) {
    throw new HttpError(400, "Rider Agreement & Privacy Policy must be accepted.");
  }

  const existing = await env.DB.prepare(
    "SELECT uid FROM riders WHERE lower(email) = ? OR phone = ? LIMIT 1"
  )
    .bind(email, phone)
    .first();
  if (existing) {
    throw new HttpError(409, "This email or mobile is already registered.");
  }

  const uid = generateId("rider");
  const now = Date.now();
  const passwordHash = await hashPassword(password);
  const agreementVersion = cleanText(body.agreementAcceptedVersion || "1.0", 32);
  const agreementHash = cleanText(body.agreementAcceptedHash || "", 128);
  const agreementAt = finiteNumber(body.agreementAcceptedAt) || now;

  await env.DB.prepare(
    `INSERT INTO riders (
      uid, name, email, phone, password_hash, upi_id, vehicle,
      approved, online, suspended,
      agreement_accepted, privacy_policy_accepted,
      agreement_accepted_version, agreement_accepted_hash, agreement_accepted_at,
      created_at, last_seen
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, 1, ?, ?, ?, ?, ?)`
  )
    .bind(uid, name, email, phone, passwordHash, upiId, vehicle, agreementVersion, agreementHash, agreementAt, now, now)
    .run();

  await env.DB.prepare(
    `INSERT INTO agreement_audit_logs (
      id, rider_uid, agreement_version, agreement_hash, agreement_title, privacy_policy_title, accepted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(generateId("agr"), uid, agreementVersion, agreementHash, "Rider Agreement", "Privacy Policy", agreementAt)
    .run();

  const token = await signJwt({ sub: uid, email }, env.JWT_SECRET);
  return jsonResponse(
    {
      token,
      user: { uid, email, name },
    },
    201,
    corsHeaders
  );
}

async function handleForgotPassword(request, env, corsHeaders) {
  const body = await readJsonBody(request);
  const email = String(body.email || "").trim().toLowerCase();
  if (!isValidEmail(email)) {
    throw new HttpError(400, "Please enter a valid registered email address.");
  }

  await env.DB.prepare(
    "INSERT INTO password_reset_requests (id, email, created_at) VALUES (?, ?, ?)"
  )
    .bind(generateId("rst"), email, Date.now())
    .run();

  return jsonResponse(
    {
      ok: true,
      message: "If an account exists for this email, a reset request has been logged with admin support.",
    },
    200,
    corsHeaders
  );
}

async function handleLookupPhone(url, env, corsHeaders) {
  const phone = normalizePhone(url.searchParams.get("phone"));
  if (!isValidIndianMobile(phone)) {
    throw new HttpError(400, "Invalid 10-digit mobile number.");
  }
  const row = await env.DB.prepare("SELECT email FROM riders WHERE phone = ? LIMIT 1")
    .bind(phone)
    .first();
  if (!row) {
    return jsonResponse({ error: "No rider account linked to this mobile number." }, 404, corsHeaders);
  }
  return jsonResponse({ email: row.email }, 200, corsHeaders);
}

// ---------------------------------------------------------------------------
// Sync & Settings Loaders
// ---------------------------------------------------------------------------

async function loadPublicSettings(db) {
  const settingsRow = await db.prepare("SELECT * FROM admin_settings WHERE id = 1").first();
  const legalRow = await db.prepare("SELECT * FROM legal_documents WHERE id = 1").first();
  return {
    settings: mapAdminSettings(settingsRow),
    agreement: mapLegalDocuments(legalRow),
  };
}

async function loadRiderSyncSnapshot(db, uid) {
  const [
    riderRow,
    storesRes,
    settingsRow,
    legalRow,
    ordersRes,
    ratingsRes,
    feedbacksRes,
    emergenciesRes,
    settlementsRes,
    payoutsRes,
  ] = await Promise.all([
    db.prepare("SELECT * FROM riders WHERE uid = ? LIMIT 1").bind(uid).first(),
    db.prepare("SELECT * FROM stores").all(),
    db.prepare("SELECT * FROM admin_settings WHERE id = 1").first(),
    db.prepare("SELECT * FROM legal_documents WHERE id = 1").first(),
    db
      .prepare(
        "SELECT * FROM orders WHERE delivery_uid = ? OR assigned_rider_id = ? ORDER BY created_at DESC LIMIT 250"
      )
      .bind(uid, uid)
      .all(),
    db
      .prepare("SELECT * FROM rider_ratings WHERE rider_uid = ? ORDER BY created_at DESC LIMIT 100")
      .bind(uid)
      .all(),
    db
      .prepare("SELECT * FROM feedbacks WHERE uid = ? ORDER BY created_at DESC LIMIT 100")
      .bind(uid)
      .all(),
    db
      .prepare("SELECT * FROM emergency_requests WHERE rider_id = ? ORDER BY created_at DESC LIMIT 100")
      .bind(uid)
      .all(),
    db
      .prepare("SELECT * FROM settlements WHERE rider_uid = ? ORDER BY created_at DESC LIMIT 100")
      .bind(uid)
      .all(),
    db
      .prepare("SELECT * FROM rider_payouts WHERE rider_uid = ? ORDER BY created_at DESC LIMIT 100")
      .bind(uid)
      .all(),
  ]);

  if (!riderRow) return { rider: null };

  const storesMap = {};
  for (const s of storesRes.results || []) {
    storesMap[s.id] = {
      id: s.id,
      name: s.name,
      address: s.address,
      phone: s.phone,
      lat: s.lat,
      lng: s.lng,
      locationLink: s.location_link || "",
    };
  }

  return {
    rider: mapRiderProfile(riderRow),
    stores: storesMap,
    adminSettings: mapAdminSettings(settingsRow),
    agreement: mapLegalDocuments(legalRow),
    orders: (ordersRes.results || []).map(mapOrderRecord),
    ratings: (ratingsRes.results || []).map((r) => ({
      id: r.id,
      customerName: r.customer_name,
      rating: r.rating,
      comment: r.comment,
      createdAt: r.created_at,
    })),
    feedbacks: (feedbacksRes.results || []).map((f) => ({
      id: f.id,
      uid: f.uid,
      role: f.role,
      name: f.name,
      phone: f.phone,
      subject: f.subject,
      message: f.message,
      status: f.status,
      adminReply: f.admin_reply,
      createdAt: f.created_at,
    })),
    emergencies: (emergenciesRes.results || []).map((e) => ({
      id: e.id,
      orderId: e.order_id,
      riderId: e.rider_id,
      reason: e.reason,
      description: e.description,
      status: e.status,
      createdAt: e.created_at,
    })),
    settlements: (settlementsRes.results || []).map((s) => ({
      id: s.id,
      riderUid: s.rider_uid,
      riderName: s.rider_name,
      amount: s.amount,
      mode: s.mode,
      utr: s.utr,
      status: s.status,
      createdAt: s.created_at,
    })),
    payouts: (payoutsRes.results || []).map((p) => ({
      id: p.id,
      riderUid: p.rider_uid,
      riderName: p.rider_name,
      riderPhone: p.rider_phone,
      riderUpiId: p.rider_upi_id,
      amount: p.amount,
      status: p.status,
      adminRef: p.admin_ref,
      createdAt: p.created_at,
    })),
  };
}

// ---------------------------------------------------------------------------
// Rider Profile, Duty, KYC, Location & Agreements
// ---------------------------------------------------------------------------

async function handleAcceptAgreements(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const version = cleanText(body.agreementVersion || "1.0", 32);
  const hash = cleanText(body.agreementHash || "", 128);
  const title = cleanText(body.agreementTitle || "Rider Agreement", 120);
  const privacyTitle = cleanText(body.privacyPolicyTitle || "Privacy Policy", 120);
  const acceptedAt = finiteNumber(body.acceptedAt) || Date.now();

  await env.DB.prepare(
    `UPDATE riders
     SET agreement_accepted = 1,
         privacy_policy_accepted = 1,
         agreement_accepted_version = ?,
         agreement_accepted_hash = ?,
         agreement_accepted_at = ?
     WHERE uid = ?`
  )
    .bind(version, hash, acceptedAt, auth.uid)
    .run();

  await env.DB.prepare(
    `INSERT INTO agreement_audit_logs (
      id, rider_uid, agreement_version, agreement_hash, agreement_title, privacy_policy_title, accepted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(generateId("agr"), auth.uid, version, hash, title, privacyTitle, acceptedAt)
    .run();

  return jsonResponse({ ok: true }, 200, corsHeaders);
}

async function handleDutyToggle(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const online = Boolean(body.online);
  const now = Date.now();
  const shiftStartedAt = online ? finiteNumber(body.shiftStartedAt) || now : 0;
  const prevShiftStart = finiteNumber(body.previousShiftStartedAt) || 0;

  if (online) {
    const rider = await env.DB.prepare(
      "SELECT approved, suspended FROM riders WHERE uid = ? LIMIT 1"
    )
      .bind(auth.uid)
      .first();
    if (!rider) throw new HttpError(404, "Rider not found.");
    if (rider.suspended) throw new HttpError(403, "Rider account is suspended.");
    if (!rider.approved) throw new HttpError(403, "Rider account awaits admin approval.");
  }

  await env.DB.prepare(
    "UPDATE riders SET online = ?, shift_started_at = ?, last_seen = ? WHERE uid = ?"
  )
    .bind(online ? 1 : 0, shiftStartedAt, now, auth.uid)
    .run();

  const durationMs = !online && prevShiftStart > 0 ? Math.max(0, now - prevShiftStart) : 0;
  await env.DB.prepare(
    `INSERT INTO rider_shift_logs (id, rider_uid, action, shift_started_at, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(generateId("shift"), auth.uid, online ? "ONLINE" : "OFFLINE", shiftStartedAt, durationMs, now)
    .run();

  return jsonResponse({ ok: true, online }, 200, corsHeaders);
}

async function handleKycSubmit(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const licenseNumber = cleanText(body.licenseNumber, 40).toUpperCase();
  const vehicleRegNumber = cleanText(body.vehicleRegNumber, 40).toUpperCase();
  const idLast4 = String(body.idLast4 || "").replace(/\D/g, "").slice(-4);
  const emergencyName = cleanText(body.emergencyContactName, 80);
  const emergencyPhone = normalizePhone(body.emergencyContactPhone);
  const idPhoto = String(body.idDocumentPhoto || "").slice(0, 1_000_000);
  const selfiePhoto = String(body.selfiePhoto || "").slice(0, 1_000_000);

  if (licenseNumber.length < 4 || vehicleRegNumber.length < 4 || idLast4.length !== 4) {
    throw new HttpError(400, "Complete license, vehicle registration, and last 4 ID digits are required.");
  }
  if (!isValidIndianMobile(emergencyPhone)) {
    throw new HttpError(400, "Valid 10-digit emergency contact phone is required.");
  }

  await env.DB.prepare(
    `UPDATE riders
     SET kyc_license_number = ?,
         kyc_vehicle_reg_number = ?,
         kyc_id_last4 = ?,
         kyc_emergency_contact_name = ?,
         kyc_emergency_contact_phone = ?,
         kyc_id_document_photo = ?,
         kyc_selfie_photo = ?,
         kyc_status = 'PENDING',
         kyc_note = '',
         kyc_submitted_at = ?
     WHERE uid = ?`
  )
    .bind(
      licenseNumber,
      vehicleRegNumber,
      idLast4,
      emergencyName,
      emergencyPhone,
      idPhoto,
      selfiePhoto,
      Date.now(),
      auth.uid
    )
    .run();

  return jsonResponse({ ok: true }, 200, corsHeaders);
}

async function handleRiderLocation(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const lat = finiteNumber(body.lat);
  const lng = finiteNumber(body.lng);
  if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new HttpError(400, "Valid GPS coordinates are required.");
  }
  const accuracy = finiteNumber(body.accuracy);
  const speedKmh = finiteNumber(body.speedKmh);
  const bearing = finiteNumber(body.bearing);
  const batteryPct = finiteNumber(body.batteryPct);

  await env.DB.prepare(
    `UPDATE riders
     SET lat = ?, lng = ?, accuracy = ?, speed_kmh = ?, bearing = ?, battery_pct = ?, last_seen = ?
     WHERE uid = ?`
  )
    .bind(lat, lng, accuracy, speedKmh, bearing, batteryPct, Date.now(), auth.uid)
    .run();

  return jsonResponse({ ok: true }, 200, corsHeaders);
}

async function handleUpdateProfile(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const name = cleanText(body.name, 80);
  const phone = normalizePhone(body.phone);
  const upiId = cleanText(body.upiId, 100);
  const vehicle = cleanText(body.vehicle, 120);

  if (name.length < 2) throw new HttpError(400, "Valid rider name is required.");
  if (!isValidIndianMobile(phone)) throw new HttpError(400, "Valid 10-digit mobile number is required.");
  if (!isValidUpi(upiId)) throw new HttpError(400, "Valid UPI ID is required.");
  if (vehicle.length < 3) throw new HttpError(400, "Vehicle details are required.");

  const conflict = await env.DB.prepare(
    "SELECT uid FROM riders WHERE phone = ? AND uid != ? LIMIT 1"
  )
    .bind(phone, auth.uid)
    .first();
  if (conflict) {
    throw new HttpError(409, "Mobile number is already linked to another rider.");
  }

  await env.DB.prepare(
    "UPDATE riders SET name = ?, phone = ?, upi_id = ?, vehicle = ? WHERE uid = ?"
  )
    .bind(name, phone, upiId, vehicle, auth.uid)
    .run();

  return jsonResponse({ ok: true }, 200, corsHeaders);
}

// ---------------------------------------------------------------------------
// Orders & Delivery Lifecycle Handlers
// ---------------------------------------------------------------------------

async function getOwnedOrder(db, orderId, uid) {
  const row = await db
    .prepare("SELECT * FROM orders WHERE order_id = ? AND (delivery_uid = ? OR assigned_rider_id = ?) LIMIT 1")
    .bind(orderId, uid, uid)
    .first();
  if (!row) {
    throw new HttpError(403, `Order ${orderId} is not assigned to your rider account.`);
  }
  return row;
}

async function handleOrderLocation(request, env, auth, orderId, corsHeaders) {
  await getOwnedOrder(env.DB, orderId, auth.uid);
  const body = await readJsonBody(request);
  const lat = finiteNumber(body.lat);
  const lng = finiteNumber(body.lng);
  if (lat === null || lng === null) {
    throw new HttpError(400, "Valid coordinates are required.");
  }
  const accuracy = finiteNumber(body.accuracy);
  const now = Date.now();

  await env.DB.prepare(
    "UPDATE orders SET rider_lat = ?, rider_lng = ?, last_location_update = ? WHERE order_id = ?"
  )
    .bind(lat, lng, now, orderId)
    .run();

  if (body.saveTrail) {
    await env.DB.prepare(
      `INSERT INTO order_location_history (id, order_id, rider_uid, lat, lng, accuracy, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(generateId("loc"), orderId, auth.uid, lat, lng, accuracy, now)
      .run();
  }

  return jsonResponse({ ok: true }, 200, corsHeaders);
}

async function handleOrdersAccept(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const orderIds = Array.isArray(body.orderIds) ? body.orderIds.map(String).filter(Boolean) : [];
  if (orderIds.length === 0) throw new HttpError(400, "orderIds required.");

  const now = Date.now();
  for (const orderId of orderIds) {
    await getOwnedOrder(env.DB, orderId, auth.uid);
    await env.DB.prepare(
      `UPDATE orders
       SET rider_accepted = 1,
           rider_accepted_at = ?,
           delivery_uid = ?,
           assigned_rider_id = ?
       WHERE order_id = ?`
    )
      .bind(now, auth.uid, auth.uid, orderId)
      .run();
  }
  return jsonResponse({ ok: true }, 200, corsHeaders);
}

async function handleOrdersPass(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const orderIds = Array.isArray(body.orderIds) ? body.orderIds.map(String).filter(Boolean) : [];
  if (orderIds.length === 0) throw new HttpError(400, "orderIds required.");

  const settings = await env.DB.prepare("SELECT allow_rider_pass_trip, max_rider_cash_limit FROM admin_settings WHERE id = 1").first();
  if (settings && !settings.allow_rider_pass_trip) {
    throw new HttpError(403, "Passing trips is disabled by admin.");
  }

  const maxCashLimit = finiteNumber(settings?.max_rider_cash_limit) || 3000.0;
  let reassignedAny = false;
  let reassignedToUid = null;

  const candidatesRes = await env.DB.prepare(
    "SELECT uid, lat, lng FROM riders WHERE approved = 1 AND online = 1 AND suspended = 0 AND uid != ?"
  )
    .bind(auth.uid)
    .all();
  const candidates = candidatesRes.results || [];

  for (const orderId of orderIds) {
    const order = await getOwnedOrder(env.DB, orderId, auth.uid);
    if (order.pickup_verified) {
      throw new HttpError(400, "Cannot pass an order after pickup verification.");
    }

    const rejected = safeParseJsonObject(order.rejected_by_riders_json);
    rejected[auth.uid] = true;

    let storeLat = null;
    let storeLng = null;
    if (order.restaurant_id) {
      const store = await env.DB.prepare("SELECT lat, lng FROM stores WHERE id = ? LIMIT 1")
        .bind(order.restaurant_id)
        .first();
      if (store) {
        storeLat = store.lat;
        storeLng = store.lng;
      }
    }

    let bestCandidate = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const c of candidates) {
      if (rejected[c.uid]) continue;
      const cashInHand = await computeRiderCashInHand(env.DB, c.uid);
      if (cashInHand >= maxCashLimit) continue;
      const dist = haversineKm(storeLat, storeLng, c.lat, c.lng) ?? 9999;
      if (dist < bestDist) {
        bestDist = dist;
        bestCandidate = c;
      }
    }

    const rejectedJson = JSON.stringify(rejected);
    if (bestCandidate) {
      reassignedAny = true;
      reassignedToUid = bestCandidate.uid;
      await env.DB.prepare(
        `UPDATE orders
         SET delivery_uid = ?,
             assigned_rider_id = ?,
             rider_accepted = NULL,
             rider_accepted_at = NULL,
             rejected_by_riders_json = ?
         WHERE order_id = ?`
      )
        .bind(bestCandidate.uid, bestCandidate.uid, rejectedJson, orderId)
        .run();
    } else {
      await env.DB.prepare(
        `UPDATE orders
         SET delivery_uid = NULL,
             assigned_rider_id = NULL,
             rider_accepted = NULL,
             rider_accepted_at = NULL,
             rejected_by_riders_json = ?
         WHERE order_id = ?`
      )
        .bind(rejectedJson, orderId)
        .run();
    }
  }

  return jsonResponse({ ok: true, reassigned: reassignedAny, reassignedTo: reassignedToUid }, 200, corsHeaders);
}

async function handlePickupVerify(request, env, auth, orderId, corsHeaders) {
  const order = await getOwnedOrder(env.DB, orderId, auth.uid);
  const body = await readJsonBody(request);
  const now = Date.now();
  const expiresAt = finiteNumber(body.deliveryOtpExpiresAt) || now + 24 * 3600 * 1000;
  const lat = finiteNumber(body.lat);
  const lng = finiteNumber(body.lng);

  const nextStatus =
    String(order.status || "").toUpperCase() === "DELIVERED" ? "DELIVERED" : "PICKED_UP";

  await env.DB.prepare(
    `UPDATE orders
     SET pickup_verified = 1,
         pickup_verified_at = ?,
         cancellation_locked = 1,
         status = ?,
         delivery_otp_expires_at = ?,
         rider_lat = COALESCE(?, rider_lat),
         rider_lng = COALESCE(?, rider_lng),
         last_location_update = ?
     WHERE order_id = ?`
  )
    .bind(now, nextStatus, expiresAt, lat, lng, now, orderId)
    .run();

  return jsonResponse({ ok: true }, 200, corsHeaders);
}

async function handleStartTransit(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const orderIds = Array.isArray(body.orderIds) ? body.orderIds.map(String).filter(Boolean) : [];
  if (orderIds.length === 0) throw new HttpError(400, "orderIds required.");
  const lat = finiteNumber(body.lat);
  const lng = finiteNumber(body.lng);
  const now = Date.now();

  for (const orderId of orderIds) {
    const order = await getOwnedOrder(env.DB, orderId, auth.uid);
    if (!order.pickup_verified) {
      throw new HttpError(400, `Pickup must be verified before starting transit for ${orderId}.`);
    }
    await env.DB.prepare(
      `UPDATE orders
       SET status = 'OUT_FOR_DELIVERY',
           rider_lat = COALESCE(?, rider_lat),
           rider_lng = COALESCE(?, rider_lng),
           last_location_update = ?
       WHERE order_id = ?`
    )
      .bind(lat, lng, now, orderId)
      .run();
  }
  return jsonResponse({ ok: true }, 200, corsHeaders);
}

async function handleCompleteDelivery(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const orderIds = Array.isArray(body.orderIds) ? body.orderIds.map(String).filter(Boolean) : [];
  if (orderIds.length === 0) throw new HttpError(400, "orderIds required.");

  const now = Date.now();
  const deliveryProofPhoto =
    typeof body.deliveryProofPhoto === "string" ? body.deliveryProofPhoto.slice(0, 1_500_000) : null;
  const orderEarnings =
    body.orderEarnings && typeof body.orderEarnings === "object" ? body.orderEarnings : {};

  for (const orderId of orderIds) {
    const order = await getOwnedOrder(env.DB, orderId, auth.uid);
    if (!order.pickup_verified) {
      throw new HttpError(400, `Pickup must be verified before completing ${orderId}.`);
    }
    const earningInfo = orderEarnings[orderId] || {};
    const riderEarning = finiteNumber(earningInfo.riderEarning);
    const riderPerKmRate = finiteNumber(earningInfo.riderPerKmRate);
    const distanceKm = finiteNumber(earningInfo.distanceKm);

    await env.DB.prepare(
      `UPDATE orders
       SET status = 'DELIVERED',
           delivered_at = ?,
           delivery_proof_photo = COALESCE(?, delivery_proof_photo),
           rider_earning = COALESCE(?, rider_earning),
           rider_per_km_rate = COALESCE(?, rider_per_km_rate),
           distance_km = COALESCE(?, distance_km)
       WHERE order_id = ?`
    )
      .bind(now, deliveryProofPhoto, riderEarning, riderPerKmRate, distanceKm, orderId)
      .run();
  }

  return jsonResponse({ ok: true }, 200, corsHeaders);
}

// ---------------------------------------------------------------------------
// Emergencies, Payouts, COD Settlements, Feedbacks & Security Logs
// ---------------------------------------------------------------------------

async function handleEmergencySubmit(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const orderIds = Array.isArray(body.orderIds) ? body.orderIds.map(String).filter(Boolean) : [];
  const reason = cleanText(body.reason, 120);
  const description = cleanText(body.description, 500);
  if (!reason) throw new HttpError(400, "Emergency reason is required.");

  const now = Date.now();
  const targetOrders = orderIds.length > 0 ? orderIds : ["GENERAL"];
  for (const orderId of targetOrders) {
    if (orderId !== "GENERAL") {
      await getOwnedOrder(env.DB, orderId, auth.uid);
      await env.DB.prepare(
        "UPDATE orders SET emergency_alert = 1, emergency_details = ? WHERE order_id = ?"
      )
        .bind(`${reason}: ${description}`.slice(0, 300), orderId)
        .run();
    }
    await env.DB.prepare(
      `INSERT INTO emergency_requests (id, order_id, rider_id, reason, description, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?)`
    )
      .bind(generateId("em"), orderId, auth.uid, reason, description, now)
      .run();
  }
  return jsonResponse({ ok: true }, 201, corsHeaders);
}

async function handlePayoutSubmit(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const amount = finiteNumber(body.amount);
  const upiId = cleanText(body.riderUpiId, 100);
  if (amount === null || amount <= 0) throw new HttpError(400, "Valid withdrawal amount required.");
  if (!isValidUpi(upiId)) throw new HttpError(400, "Valid UPI ID required.");

  const settings = await env.DB.prepare(
    "SELECT min_rider_payout, max_rider_payout FROM admin_settings WHERE id = 1"
  ).first();
  const minPayout = settings?.min_rider_payout ?? 10.0;
  const maxPayout = settings?.max_rider_payout ?? 10000.0;
  if (amount < minPayout || amount > maxPayout) {
    throw new HttpError(400, `Payout must be between ₹${minPayout} and ₹${maxPayout}.`);
  }

  const rider = await env.DB.prepare("SELECT name, phone FROM riders WHERE uid = ? LIMIT 1")
    .bind(auth.uid)
    .first();
  if (!rider) throw new HttpError(404, "Rider not found.");

  const rounded = Math.round(amount * 100) / 100;
  await env.DB.prepare(
    `INSERT INTO rider_payouts (id, rider_uid, rider_name, rider_phone, rider_upi_id, amount, status, admin_ref, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', '', ?)`
  )
    .bind(generateId("pay"), auth.uid, rider.name, rider.phone, upiId, rounded, Date.now())
    .run();

  return jsonResponse({ ok: true }, 201, corsHeaders);
}

async function handleSettlementSubmit(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const amount = finiteNumber(body.amount);
  const mode = String(body.mode || "UPI").trim().toUpperCase();
  const utr = cleanText(body.utr || (mode === "UPI" ? "" : "PHYSICAL_HANDOVER"), 64);

  if (amount === null || amount <= 0) throw new HttpError(400, "Valid COD deposit amount required.");
  if (mode !== "UPI" && mode !== "CASH") throw new HttpError(400, "Invalid settlement mode.");
  if (mode === "UPI" && utr.length < 6) throw new HttpError(400, "Valid UTR reference required for UPI deposit.");

  const settings = await env.DB.prepare(
    "SELECT min_rider_cod_deposit, max_rider_cod_deposit FROM admin_settings WHERE id = 1"
  ).first();
  const minCod = settings?.min_rider_cod_deposit ?? 10.0;
  const maxCod = settings?.max_rider_cod_deposit ?? 25000.0;
  if (amount < minCod || amount > maxCod) {
    throw new HttpError(400, `COD deposit must be between ₹${minCod} and ₹${maxCod}.`);
  }

  const rider = await env.DB.prepare("SELECT name FROM riders WHERE uid = ? LIMIT 1")
    .bind(auth.uid)
    .first();
  if (!rider) throw new HttpError(404, "Rider not found.");

  const rounded = Math.round(amount * 100) / 100;
  await env.DB.prepare(
    `INSERT INTO settlements (id, rider_uid, rider_name, amount, mode, utr, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)`
  )
    .bind(generateId("cod"), auth.uid, rider.name, rounded, mode, utr, Date.now())
    .run();

  return jsonResponse({ ok: true }, 201, corsHeaders);
}

async function handleFeedbackSubmit(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const subject = cleanText(body.subject, 120);
  const message = cleanText(body.message, 1000);
  if (!subject || !message) throw new HttpError(400, "Subject and message are required.");

  const rider = await env.DB.prepare("SELECT name, phone FROM riders WHERE uid = ? LIMIT 1")
    .bind(auth.uid)
    .first();

  await env.DB.prepare(
    `INSERT INTO feedbacks (id, uid, role, name, phone, subject, message, status, admin_reply, created_at)
     VALUES (?, ?, 'RIDER', ?, ?, ?, ?, 'OPEN', '', ?)`
  )
    .bind(
      generateId("fb"),
      auth.uid,
      rider?.name || "Rider",
      rider?.phone || "",
      subject,
      message,
      Date.now()
    )
    .run();

  return jsonResponse({ ok: true }, 201, corsHeaders);
}

async function handleSecurityLogSubmit(request, env, auth, corsHeaders) {
  const body = await readJsonBody(request);
  const orderId = cleanText(body.orderId || "UNKNOWN", 64);
  const eventType = cleanText(body.eventType || "SECURITY_EVENT", 64);
  const attemptedAction = cleanText(body.attemptedAction || "", 300);
  const result = cleanText(body.result || "BLOCKED", 32);

  await env.DB.prepare(
    `INSERT INTO rider_security_logs (id, order_id, rider_id, event_type, attempted_action, result, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(generateId("sec"), orderId, auth.uid, eventType, attemptedAction, result, Date.now())
    .run();

  return jsonResponse({ ok: true }, 201, corsHeaders);
}

// ---------------------------------------------------------------------------
// Row Mappers & Helpers
// ---------------------------------------------------------------------------

function mapRiderProfile(r) {
  return {
    uid: r.uid,
    name: r.name,
    email: r.email,
    phone: r.phone,
    upiId: r.upi_id,
    vehicle: r.vehicle,
    approved: Boolean(r.approved),
    online: Boolean(r.online),
    suspended: Boolean(r.suspended),
    adminNote: r.admin_note || "",
    ratingAvg: Number(r.rating_avg ?? 5.0),
    ratingCount: Number(r.rating_count ?? 0),
    lat: r.lat,
    lng: r.lng,
    accuracy: r.accuracy,
    lastSeen: Number(r.last_seen ?? 0),
    shiftStartedAt: Number(r.shift_started_at ?? 0),
    agreementAccepted: Boolean(r.agreement_accepted),
    privacyPolicyAccepted: Boolean(r.privacy_policy_accepted),
    agreementAcceptedVersion: r.agreement_accepted_version || "",
    agreementAcceptedHash: r.agreement_accepted_hash || "",
    agreementAcceptedAt: Number(r.agreement_accepted_at ?? 0),
    kyc: {
      licenseNumber: r.kyc_license_number || "",
      vehicleRegNumber: r.kyc_vehicle_reg_number || "",
      idLast4: r.kyc_id_last4 || "",
      emergencyContactName: r.kyc_emergency_contact_name || "",
      emergencyContactPhone: r.kyc_emergency_contact_phone || "",
      kycStatus: r.kyc_status || "NOT_SUBMITTED",
      kycNote: r.kyc_note || "",
      idDocumentPhoto: r.kyc_id_document_photo || "",
      selfiePhoto: r.kyc_selfie_photo || "",
      submittedAt: Number(r.kyc_submitted_at ?? 0),
    },
  };
}

function mapAdminSettings(s) {
  if (!s) return {};
  return {
    upiId: s.upi_id,
    riderBaseFee: Number(s.rider_base_fee),
    distanceEarningsEnabled: Boolean(s.distance_earnings_enabled),
    riderPerKmRate: Number(s.rider_per_km_rate),
    riderDistanceBasePay: Number(s.rider_distance_base_pay),
    riderBaseDistanceKm: Number(s.rider_base_distance_km),
    riderMinTripEarning: Number(s.rider_min_trip_earning),
    distanceRoadMultiplier: Number(s.distance_road_multiplier),
    maxRiderCashLimit: Number(s.max_rider_cash_limit),
    riderAcceptTimeoutSec: Number(s.rider_accept_timeout_sec),
    minRiderPayout: Number(s.min_rider_payout),
    maxRiderPayout: Number(s.max_rider_payout),
    minRiderCodDeposit: Number(s.min_rider_cod_deposit),
    maxRiderCodDeposit: Number(s.max_rider_cod_deposit),
    allowRiderPassTrip: Boolean(s.allow_rider_pass_trip),
    allowRiderSos: Boolean(s.allow_rider_sos),
    riderAnnouncement: s.rider_announcement || "",
    supportPhone: s.support_phone || "",
    supportWhatsapp: s.support_whatsapp || "",
    supportHours: s.support_hours || "",
    dailyTripTarget: Number(s.daily_trip_target),
    dailyBonusAmount: Number(s.daily_bonus_amount),
    requireDeliveryPhoto: Boolean(s.require_delivery_photo),
    maintenanceMode: Boolean(s.maintenance_mode),
    maintenanceMessage: s.maintenance_message || "",
  };
}

function mapLegalDocuments(l) {
  if (!l) return {};
  return {
    agreementVersion: l.agreement_version || "1.0",
    agreementTitle: l.agreement_title || "",
    agreementContent: l.agreement_content || "",
    privacyPolicyTitle: l.privacy_policy_title || "",
    privacyPolicyContent: l.privacy_policy_content || "",
    agreementUrl: l.agreement_url || "",
    privacyPolicyUrl: l.privacy_policy_url || "",
    updatedAt: Number(l.updated_at ?? 0),
    requireAgreementAcceptance: Boolean(l.require_agreement_acceptance),
  };
}

function mapOrderRecord(o) {
  return {
    orderId: o.order_id,
    batchGroupId: o.batch_group_id || "",
    customerUid: o.customer_uid || "",
    restaurantId: o.restaurant_id || "",
    phone: o.phone || "",
    address: o.address || "Gossaigaon",
    customerLat: o.customer_lat,
    customerLng: o.customer_lng,
    locationLink: o.location_link,
    paymentMode: o.payment_mode || "COD",
    paymentStatus: o.payment_status || "PENDING",
    status: o.status || "PENDING",
    readyForPickup: Boolean(o.ready_for_pickup),
    readyForPickupAt: o.ready_for_pickup_at,
    totalAmount: Number(o.total_amount ?? 0),
    deliveryCharge: o.delivery_charge,
    distanceKm: o.distance_km,
    riderPerKmRate: o.rider_per_km_rate,
    riderEarning: o.rider_earning,
    deliveryUid: o.delivery_uid,
    assignedRiderId: o.assigned_rider_id,
    riderAccepted: o.rider_accepted === null || o.rider_accepted === undefined ? null : Boolean(o.rider_accepted),
    riderAcceptedAt: o.rider_accepted_at,
    createdAt: o.created_at,
    deliveredAt: o.delivered_at,
    pickupOtp: o.pickup_otp,
    pickupOtpHash: o.pickup_otp_hash,
    pickupVerified: Boolean(o.pickup_verified),
    pickupVerifiedAt: o.pickup_verified_at,
    cancellationLocked: Boolean(o.cancellation_locked),
    deliveryOtp: o.delivery_otp,
    deliveryOtpHash: o.delivery_otp_hash,
    deliveryOtpExpiresAt: o.delivery_otp_expires_at,
    deliveryProofPhoto: o.delivery_proof_photo,
    emergencyAlert: Boolean(o.emergency_alert),
    emergencyDetails: o.emergency_details,
    cancellationRequested: Boolean(o.cancellation_requested),
    cancellationReason: o.cancellation_reason,
    lastLocationUpdate: o.last_location_update,
    riderLat: o.rider_lat,
    riderLng: o.rider_lng,
    rejectedByRiders: safeParseJsonObject(o.rejected_by_riders_json),
    items: safeParseJsonArray(o.items_json),
  };
}

function safeParseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function safeParseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function computeRiderCashInHand(db, uid) {
  const codDelivered = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS total
       FROM orders
       WHERE (delivery_uid = ? OR assigned_rider_id = ?)
         AND upper(payment_mode) = 'COD'
         AND upper(status) = 'DELIVERED'`
    )
    .bind(uid, uid)
    .first();

  const settled = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM settlements
       WHERE rider_uid = ? AND upper(status) IN ('APPROVED', 'PAID', 'COMPLETED', 'PENDING')`
    )
    .bind(uid)
    .first();

  return Math.max(0, Number(codDelivered?.total || 0) - Number(settled?.total || 0));
}

function haversineKm(lat1, lon1, lat2, lon2) {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const r = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return r * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}
