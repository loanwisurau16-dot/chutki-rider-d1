import { connect } from "cloudflare:sockets";
const encoder = new TextEncoder();

function b64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function unb64(value) {
  const s = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(s + "=".repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: 100000,
    hash: "SHA-256"
  }, key, 256);

  return new Uint8Array(bits);
}


async function sha256TokenHash(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false, ["sign"]
  );
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return b64(new Uint8Array(digest));
}
function constantTimeTextEqual(a, b) {
  const left = String(a || ""), right = String(b || "");
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}
function randomSixDigitCode() {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
}
function smtpBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}
async function readSmtpReply(reader, state) {
  const lines = [];
  while (true) {
    const index = state.buffer.indexOf("\r\n");
    if (index >= 0) {
      const line = state.buffer.slice(0, index);
      state.buffer = state.buffer.slice(index + 2);
      lines.push(line);
      if (/^\d{3} /.test(line)) return { code: Number(line.slice(0, 3)), lines };
      continue;
    }
    const chunk = await reader.read();
    if (chunk.done) throw new Error("smtp_connection_closed");
    state.buffer += state.decoder.decode(chunk.value, { stream: true });
  }
}
async function sendGmailEmail(env, recipient, subject, plainText) {
  const username = String(env.GMAIL_SMTP_USER || "").trim();
  const password = String(env.GMAIL_SMTP_APP_PASSWORD || "").replace(/\s+/g, "");
  const to = String(recipient || "").trim();
  if (!username || !password || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error("email_configuration_missing");

  let socket, reader, writer;
  try {
    // Gmail supports implicit TLS on 465. Use AUTH LOGIN rather than the
    // previous 587/STARTTLS + AUTH PLAIN path.
    socket = connect({ hostname: "smtp.gmail.com", port: 465 }, { secureTransport: "on" });
    reader = socket.readable.getReader();
    writer = socket.writable.getWriter();
    const state = { buffer: "", decoder: new TextDecoder() };
    const expectReply = async (codes) => {
      const result = await readSmtpReply(reader, state);
      if (!codes.includes(result.code)) throw new Error("smtp_reply_" + result.code);
      return result;
    };
    const command = async (value, codes) => {
      await writer.write(encoder.encode(value + "\r\n"));
      return expectReply(codes);
    };

    await expectReply([220]);
    const hello = await command("EHLO chutki-api.workers.dev", [250]);
    if (!hello.lines.some(line => /AUTH\b/i.test(line))) throw new Error("smtp_auth_not_advertised");
    await command("AUTH LOGIN", [334]);
    await command(smtpBase64(encoder.encode(username)), [334]);
    await command(smtpBase64(encoder.encode(password)), [235]);
    await command("MAIL FROM:<" + username + ">", [250]);
    await command("RCPT TO:<" + to + ">", [250, 251]);
    await command("DATA", [354]);

    const safeSubject = String(subject || "Chutki notification").replace(/[\r\n]+/g, " ").slice(0, 180);
    const encodedSubject = smtpBase64(encoder.encode(safeSubject));
    const bodyBase64 = smtpBase64(encoder.encode(String(plainText || "")));
    const wrappedBody = (bodyBase64.match(/.{1,76}/g) || [""]).join("\r\n");
    const message = [
      "From: Chutki <" + username + ">",
      "To: " + to,
      "Subject: =?UTF-8?B?" + encodedSubject + "?=",
      "Date: " + new Date().toUTCString(),
      "Message-ID: <" + crypto.randomUUID() + "@chutki-api.workers.dev>",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      wrappedBody,
      ""
    ].join("\r\n");
    await writer.write(encoder.encode(message + ".\r\n"));
    await expectReply([250]);
    try {
      await writer.write(encoder.encode("QUIT\r\n"));
      await expectReply([221]);
    } catch {
      // Gmail has already accepted the message after DATA returned 250.
    }
    return true;
  } finally {
    try { reader?.releaseLock(); } catch {}
    try { writer?.releaseLock(); } catch {}
    try { await socket?.close(); } catch {}
  }
}
async function issueCustomerAuthCode(env, account, purpose) {
  const nowMs = Date.now(), now = new Date(nowMs).toISOString();
  const oneHourAgo = new Date(nowMs - 60 * 60 * 1000).toISOString();
  const oneMinuteAgo = new Date(nowMs - 60 * 1000).toISOString();
  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM customer_auth_tokens WHERE user_id=? AND purpose=? AND created_at>=?"
  ).bind(account.id, purpose, oneHourAgo).first();
  if (Number(count?.total || 0) >= 5) return { sent: false, limited: true };
  const recent = await env.DB.prepare(
    "SELECT id FROM customer_auth_tokens WHERE user_id=? AND purpose=? AND created_at>=? ORDER BY created_at DESC LIMIT 1"
  ).bind(account.id, purpose, oneMinuteAgo).first();
  if (recent) return { sent: false, limited: true };

  const code = randomSixDigitCode(), tokenId = crypto.randomUUID();
  const tokenHash = await sha256TokenHash(env.JWT_SECRET, account.id + ":" + purpose + ":" + code);
  const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO customer_auth_tokens(id,user_id,purpose,token_hash,expires_at,created_at,attempts) VALUES(?,?,?,?,?,?,0)"
  ).bind(tokenId, account.id, purpose, tokenHash, expiresAt, now).run();

  const isVerification = purpose === "VERIFY_EMAIL";
  const subject = isVerification ? "Verify your Chutki email" : "Reset your Chutki password";
  const text = isVerification
    ? "Your Chutki email verification code is " + code + ".\n\nThis code expires in 10 minutes. Never share it with anyone."
    : "Your Chutki password reset code is " + code + ".\n\nThis code expires in 10 minutes. If you did not request a password reset, ignore this email. Never share this code.";
  try {
    await sendGmailEmail(env, account.email, subject, text);
  } catch (error) {
    const smtpReason = String(error?.message || "unknown_error");
    const safeReason = /^(email_configuration_missing|smtp_[a-z0-9_]+)$/.test(smtpReason)
      ? smtpReason
      : "smtp_transport_error";
    console.error("chutki_customer_auth_email_delivery_failed", {
      purpose,
      reason: safeReason
    });
    await env.DB.prepare("DELETE FROM customer_auth_tokens WHERE id=?")
      .bind(tokenId).run();
    throw new Error("email_delivery_failed");
  }
  try {
    await env.DB.prepare(
      "UPDATE customer_auth_tokens SET used_at=? WHERE user_id=? AND purpose=? AND id<>? AND used_at IS NULL"
    ).bind(now, account.id, purpose, tokenId).run();
  } catch {
    // The newly sent OTP remains valid; it is the newest token and supersedes older codes.
  }
  return { sent: true, limited: false };
}
async function verifyCustomerAuthCode(env, userId, purpose, code) {
  const row = await env.DB.prepare(
    "SELECT id,token_hash,expires_at,attempts FROM customer_auth_tokens WHERE user_id=? AND purpose=? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1"
  ).bind(userId, purpose).first();
  if (!row) return null;
  const now = new Date().toISOString();
  if (Date.parse(row.expires_at) <= Date.now() || Number(row.attempts || 0) >= 5) {
    await env.DB.prepare("UPDATE customer_auth_tokens SET used_at=? WHERE id=? AND used_at IS NULL")
      .bind(now, row.id).run();
    return null;
  }
  const expected = await sha256TokenHash(env.JWT_SECRET, userId + ":" + purpose + ":" + code);
  if (!constantTimeTextEqual(expected, row.token_hash)) {
    await env.DB.prepare(
      "UPDATE customer_auth_tokens SET attempts=attempts+1, used_at=CASE WHEN attempts+1>=5 THEN ? ELSE used_at END WHERE id=? AND used_at IS NULL"
    ).bind(now, row.id).run();
    return null;
  }
  return row;
}


async function applyVerifiedCustomerReferral(env, userId, customerName) {
  try {
    const profilePath = "customer/" + userId + "/profile";
    const profileRow = await env.DB.prepare(
      "SELECT value_json FROM admin_documents WHERE path=? LIMIT 1"
    ).bind(profilePath).first();
    const profile = profileRow?.value_json ? JSON.parse(profileRow.value_json) : {};
    const referralCode = String(profile.referredBy || "").trim().toUpperCase();
    if (!referralCode) return false;

    const allowRow = await env.DB.prepare("SELECT value FROM app_settings WHERE key='allowReferrals'").first();
    let allow = true;
    try { if (allowRow) allow = JSON.parse(allowRow.value) !== false; } catch {}
    if (!allow) return false;

    const referrer = await env.DB.prepare(
      "SELECT path FROM admin_documents WHERE path LIKE 'customer/%/profile' AND json_extract(value_json,'$.referralCode')=? LIMIT 1"
    ).bind(referralCode).first();
    if (!referrer?.path) return false;
    const referrerId = String(referrer.path).split("/")[1];
    if (!referrerId || referrerId === userId) return false;

    const loadBonus = async (key) => {
      const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key=?").bind(key).first();
      try {
        const amount = Number(JSON.parse(row?.value || "25"));
        return Number.isFinite(amount) ? Math.max(0, Math.round(amount * 100)) : 2500;
      } catch { return 2500; }
    };
    const [referrerBonus, refereeBonus] = await Promise.all([
      loadBonus("referrerBonus"), loadBonus("refereeBonus")
    ]);
    if (referrerBonus <= 0 && refereeBonus <= 0) return false;

    const now = new Date().toISOString();
    const rewardId = crypto.randomUUID();
    const rewardPath = "referral_rewards/" + userId;
    const rewardValue = JSON.stringify({
      id: rewardId, referrerId, refereeId: userId,
      referrerBonusPaise: referrerBonus, refereeBonusPaise: refereeBonus,
      createdAt: now, creditedAfterEmailVerification: true
    });
    const batch = [
      env.DB.prepare(
        "INSERT OR IGNORE INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)"
      ).bind(rewardPath, rewardValue, userId, now, now)
    ];
    const rewardExists = "EXISTS (SELECT 1 FROM admin_documents WHERE path=? AND json_extract(value_json,'$.id')=?)";

    if (refereeBonus > 0) {
      batch.push(env.DB.prepare(
        "UPDATE wallet_accounts SET balance_paise=balance_paise+?,updated_at=? WHERE customer_id=? AND " + rewardExists
      ).bind(refereeBonus, now, userId, rewardPath, rewardId));
      batch.push(env.DB.prepare(
        "INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,'Welcome referral bonus','REFERRAL',?,?,? WHERE " + rewardExists
      ).bind(crypto.randomUUID(), userId, refereeBonus, referrerId, userId, now, rewardPath, rewardId));
      batch.push(env.DB.prepare(
        "UPDATE admin_documents SET value_json=json_set(value_json,'$.walletBalance',COALESCE(CAST(json_extract(value_json,'$.walletBalance') AS REAL),0)+?),updated_at=? WHERE path=? AND " + rewardExists
      ).bind(refereeBonus / 100, now, profilePath, rewardPath, rewardId));
    }
    if (referrerBonus > 0) {
      batch.push(env.DB.prepare(
        "UPDATE wallet_accounts SET balance_paise=balance_paise+?,updated_at=? WHERE customer_id=? AND " + rewardExists
      ).bind(referrerBonus, now, referrerId, rewardPath, rewardId));
      batch.push(env.DB.prepare(
        "INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,?,'REFERRAL',?,?,? WHERE " + rewardExists
      ).bind(crypto.randomUUID(), referrerId, referrerBonus, "Referral bonus for " + String(customerName || "Customer"), userId, userId, now, rewardPath, rewardId));
      batch.push(env.DB.prepare(
        "UPDATE admin_documents SET value_json=json_set(value_json,'$.walletBalance',COALESCE(CAST(json_extract(value_json,'$.walletBalance') AS REAL),0)+?),updated_at=? WHERE path=? AND " + rewardExists
      ).bind(referrerBonus / 100, now, referrer.path, rewardPath, rewardId));
    }
    batch.push(env.DB.prepare(
      "UPDATE admin_documents SET value_json=json_set(value_json,'$.referralPending',false),updated_at=? WHERE path=? AND " + rewardExists
    ).bind(now, profilePath, rewardPath, rewardId));

    const results = await env.DB.batch(batch);
    return Number(results?.[0]?.meta?.changes || 0) === 1;
  } catch {
    return false;
  }
}

async function makeToken(user, secret) {
  const header = b64(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64(encoder.encode(JSON.stringify({
    sub: user.id,
    role: user.role,
    tv: Number(user.token_version || 0),
    exp: Math.floor(Date.now() / 1000) + 7200
  })));

  const input = header + "." + payload;

  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false, ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC", key, encoder.encode(input)
  );

  return input + "." + b64(new Uint8Array(signature));
}

async function verifyToken(token, secret) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const header = JSON.parse(new TextDecoder().decode(unb64(parts[0])));
    if (header.alg !== "HS256" || header.typ !== "JWT") return null;

    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false, ["verify"]
    );

    const valid = await crypto.subtle.verify(
      "HMAC", key, unb64(parts[2]),
      encoder.encode(parts[0] + "." + parts[1])
    );

    if (!valid) return null;

    const payload = JSON.parse(new TextDecoder().decode(unb64(parts[1])));

    if (!payload.sub || !payload.exp ||
        payload.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

const GOOGLE_WEB_CLIENT_ID = "396740286096-qpdnc5g4ja1jv7p7i04dns4or9dvpc3n.apps.googleusercontent.com";
let googleJwksCache = null;
let googleJwksCacheUntil = 0;

async function verifyGoogleIdToken(idToken) {
  try {
    const raw = String(idToken || "");
    if (raw.length < 100 || raw.length > 10000) return null;
    const parts = raw.split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(unb64(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(unb64(parts[1])));
    if (header.alg !== "RS256" || !header.kid) return null;
    const now = Math.floor(Date.now() / 1000);
    if (!claims.sub || !claims.email || !claims.exp || Number(claims.exp) <= now ||
        Number(claims.iat || 0) > now + 300 ||
        !["accounts.google.com", "https://accounts.google.com"].includes(String(claims.iss || ""))) return null;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(GOOGLE_WEB_CLIENT_ID) ||
        (claims.azp && claims.azp !== GOOGLE_WEB_CLIENT_ID) ||
        claims.email_verified !== true) return null;

    if (!googleJwksCache || Date.now() >= googleJwksCacheUntil) {
      const response = await fetch("https://www.googleapis.com/oauth2/v3/certs", {
        headers: { "Accept": "application/json" }
      });
      if (!response.ok) return null;
      const cacheControl = response.headers.get("Cache-Control") || "";
      const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
      const maxAgeSeconds = maxAgeMatch ? Math.min(3600, Math.max(60, Number(maxAgeMatch[1]))) : 300;
      const keySet = await response.json();
      if (!Array.isArray(keySet.keys)) return null;
      googleJwksCache = keySet.keys;
      googleJwksCacheUntil = Date.now() + maxAgeSeconds * 1000;
    }

    const jwk = googleJwksCache.find(key => key.kid === header.kid && key.kty === "RSA" && key.use === "sig");
    if (!jwk) {
      googleJwksCacheUntil = 0;
      return null;
    }
    const publicKey = await crypto.subtle.importKey(
      "jwk", jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false, ["verify"]
    );
    const valid = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      publicKey,
      unb64(parts[2]),
      encoder.encode(parts[0] + "." + parts[1])
    );
    if (!valid) return null;

    const email = String(claims.email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return null;
    return {
      sub: String(claims.sub),
      email,
      name: String(claims.name || email.split("@")[0]).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100),
      hd: String(claims.hd || "")
    };
  } catch {
    return null;
  }
}

const responseHeaders = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store, no-cache, must-revalidate, private"
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders
  });
}
async function getAuthUser(request, env) {
  const auth = request.headers.get("Authorization") || "";

  if (!auth.startsWith("Bearer ")) {
    return { error: response({ success: false, message: "Unauthorized" }, 401) };
  }

  const payload = await verifyToken(auth.slice(7), env.JWT_SECRET);

  if (!payload) {
    return { error: response({ success: false, message: "Invalid token" }, 401) };
  }

  const user = await env.DB.prepare(
    "SELECT id, name, email, phone, role, status, token_version FROM users WHERE id = ?"
  ).bind(payload.sub).first();

  if (!user || user.status !== "active") {
    return { error: response({ success: false, message: "Account inactive" }, 403) };
  }

  // Tokens issued before Phase 10 are treated as version 0. Password resets
  // increment the DB version, immediately invalidating previously issued tokens.
  if (Number(payload.tv || 0) !== Number(user.token_version || 0)) {
    return { error: response({ success: false, code: "TOKEN_REVOKED", message: "Session expired. Please sign in again." }, 401) };
  }

  return { user };
}

function checkRole(user, allowedRoles) {
  if (!allowedRoles.includes(user.role)) {
    return response({ success: false, message: "Forbidden: insufficient role" }, 403);
  }
  return null;
}

// Admin-configured earning values take precedence; original D1 keys remain the safe fallback.
async function getRiderEarningConfig(env) {
  const [rows, adminRow] = await Promise.all([
    env.DB.prepare("SELECT key,value FROM app_settings WHERE key IN ('rider_earning_minimum_paise','rider_earning_included_km','rider_earning_extra_per_km_paise')").all(),
    env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1").first()
  ]);
  const stored = {};
  for (const row of rows.results || []) {
    const value = Number(row.value);
    if (Number.isFinite(value)) stored[row.key] = value;
  }
  let admin = {};
  try {
    const parsed = adminRow?.value_json ? JSON.parse(adminRow.value_json) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) admin = parsed;
  } catch {}

  const minimum = Number(admin.riderMinTripEarning ?? (stored.rider_earning_minimum_paise ?? 2000) / 100);
  const included = Number(admin.riderBaseDistanceKm ?? stored.rider_earning_included_km ?? 2);
  const extra = Number(admin.riderPerKmRate ?? (stored.rider_earning_extra_per_km_paise ?? 600) / 100);
  const multiplier = Number(admin.distanceRoadMultiplier ?? 1);

  return {
    minimumPaise: Math.round((Number.isFinite(minimum) && minimum > 0 ? minimum : 20) * 100),
    includedKm: Number.isFinite(included) && included >= 0 ? included : 2,
    extraPerKmPaise: Math.round((Number.isFinite(extra) && extra >= 0 ? extra : 6) * 100),
    distanceEarningsEnabled: admin.distanceEarningsEnabled !== false,
    distanceRoadMultiplier: Number.isFinite(multiplier) && multiplier >= 0.1 && multiplier <= 5 ? multiplier : 1
  };
}

// Rider payout and COD limits come from the same explicitly published Admin settings
// projection as the Rider app. Safe defaults match the current Kotlin AdminSettings model.
async function getRiderPaymentLimits(env) {
  const keys = ["minRiderPayout", "maxRiderPayout", "minRiderCodDeposit", "maxRiderCodDeposit"];
  const placeholders = keys.map(() => "?").join(",");
  const [rows, publishedRow] = await Promise.all([
    env.DB.prepare(`SELECT key,value FROM app_settings WHERE key IN (${placeholders})`).bind(...keys).all(),
    env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first()
  ]);
  const values = {};
  for (const row of rows.results || []) {
    try { values[row.key] = JSON.parse(row.value); }
    catch { values[row.key] = row.value; }
  }
  try {
    const published = publishedRow?.value_json ? JSON.parse(publishedRow.value_json) : {};
    if (published && typeof published === "object" && !Array.isArray(published)) {
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(published, key)) values[key] = published[key];
      }
    }
  } catch {}
  const read = (key, fallback, minimum) => {
    const value = Number(values[key]);
    return Number.isFinite(value) && value >= minimum ? value : fallback;
  };
  const minPayoutPaise = Math.round(read("minRiderPayout", 10, 1) * 100);
  const maxPayoutPaise = Math.max(minPayoutPaise, Math.round(read("maxRiderPayout", 10000, 10) * 100));
  const minCodPaise = Math.round(read("minRiderCodDeposit", 10, 1) * 100);
  const maxCodPaise = Math.max(minCodPaise, Math.round(read("maxRiderCodDeposit", 25000, 10) * 100));
  return { minPayoutPaise, maxPayoutPaise, minCodPaise, maxCodPaise };
}

// Rider operational access requires explicit Admin approval.
async function checkRiderOperationalAccess(user, env) {
  const profile = await env.DB.prepare(
    "SELECT approved, suspended FROM rider_profiles WHERE rider_id = ? LIMIT 1"
  ).bind(user.id).first();

  if (!profile) {
    return response({ success: false, code: "RIDER_PROFILE_MISSING", message: "Rider profile not found. Contact Admin." }, 403);
  }
  if (Number(profile.suspended) === 1) {
    return response({ success: false, code: "RIDER_SUSPENDED", message: "Rider account is suspended. Contact Admin." }, 403);
  }
  if (Number(profile.approved) !== 1) {
    return response({ success: false, code: "RIDER_NOT_APPROVED", message: "Rider account is awaiting Admin approval." }, 403);
  }
  return null;
}
export default {
  async fetch(request, env) {
    // Compatibility adapter for the original Kotlin Rider app payload naming.
    const incoming = new URL(request.url);
    const aliases = {
      "/api/rider/duty": "/api/rider/status",
      "/api/rider/kyc": "/api/rider/kyc",
      "/api/rider/agreements/accept": "/api/rider/agreements/accept",
      "/api/payouts": "/api/rider/payouts",
      "/api/settlements": "/api/rider/

--- TRUNCATED ---
Response was ~86,612 tokens (limit: 6,000). Use more specific queries to reduce response size.