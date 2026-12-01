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

const responseHeaders = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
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
      "/api/settlements": "/api/rider/cod-settlements",
      "/api/orders/accept": "/api/rider/accept-orders",
      "/api/orders/pass": "/api/rider/pass-orders",
      "/api/orders/start-transit": "/api/rider/start-transit",
      "/api/orders/complete": "/api/rider/complete-orders"
    };
    if (aliases[incoming.pathname] && request.method !== "GET") {
      const body = await request.clone().json().catch(() => ({}));
      let target = aliases[incoming.pathname];
      if (incoming.pathname === "/api/rider/duty") {
        body.shiftStartedAt = Number(body.shiftStartedAt || 0);
      } else if (incoming.pathname === "/api/payouts") {
        body.amount_paise = Math.round(Number(body.amount || 0) * 100);
        body.rider_note = "Rider payout request";
      } else if (incoming.pathname === "/api/settlements") {
        body.amount_paise = Math.round(Number(body.amount || 0) * 100);
        body.payment_reference = String(body.utr || body.mode || "PHYSICAL-HANDOVER").trim();
        body.rider_note = "Submitted from Rider app";
        if (body.payment_reference === "PHYSICAL_HANDOVER") body.payment_reference = "PHYSICAL-HANDOVER";
      } else if (incoming.pathname === "/api/orders/accept") {
        body.order_ids = body.orderIds || [];
      } else if (incoming.pathname === "/api/orders/pass") {
        body.order_ids = body.orderIds || [];
        body.reason = String(body.reason || "Rider passed trip");
      } else if (incoming.pathname === "/api/orders/start-transit") {
        body.order_ids = body.orderIds || [];
      } else if (incoming.pathname === "/api/orders/complete") {
        body.order_ids = body.orderIds || [];
        body.delivery_proof_photo = body.deliveryProofPhoto || "";
        body.delivered_at = body.deliveredAt || Date.now();
        body.order_earnings = body.orderEarnings || {};
      }
      const targetUrl = new URL(request.url);
      targetUrl.pathname = target;
      request = new Request(targetUrl.toString(), { method: request.method, headers: request.headers, body: JSON.stringify(body) });
    } else if (incoming.pathname === "/api/rider/profile" && request.method === "PUT") {
      const body = await request.clone().json().catch(() => ({}));
      body.upi_id = body.upi_id || body.upiId || "";
      body.vehicle_type = body.vehicle_type || body.vehicle || "";
      const targetUrl = new URL(request.url);
      request = new Request(targetUrl.toString(), { method: "PUT", headers: request.headers, body: JSON.stringify(body) });
    } else if (incoming.pathname === "/api/rider/location" && request.method === "POST") {
      const body = await request.clone().json().catch(() => ({}));
      body.latitude = body.latitude ?? body.lat;
      body.longitude = body.longitude ?? body.lng;
      const targetUrl = new URL(request.url);
      request = new Request(targetUrl.toString(), { method: "POST", headers: request.headers, body: JSON.stringify(body) });
    } else if (incoming.pathname === "/api/rider/verify-pickup" && request.method === "POST") {
      const body = await request.clone().json().catch(() => ({}));
      body.order_id = body.order_id || body.orderId;
      body.pickup_code = body.pickup_code || body.pickupCode;
      const targetUrl = new URL(request.url);
      request = new Request(targetUrl.toString(), { method: "POST", headers: request.headers, body: JSON.stringify(body) });
    }
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: responseHeaders });
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return response({
        success: true,
        service: "Chutki API",
        status: "online"
      });
    }

    if (url.pathname === "/api/db-test" && request.method === "GET") {
      try {
        const result = await env.DB.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        ).all();

        return response({
          success: true,
          database: "connected",
          tables: result.results
        });
      } catch {
        return response({ success: false, message: "Database error" }, 500);
      }
    }

    // RIDER REGISTRATION: separate role and default Admin approval required.
    if (url.pathname === "/api/auth/register" && request.method === "POST") {
      const body = await request.clone().json().catch(() => ({}));
      if (body.upiId || body.vehicle || body.agreementAccepted === true) {
        try {
          const name=String(body.name||"").trim().slice(0,100);
          const email=String(body.email||"").trim().toLowerCase();
          const phone=String(body.phone||"").replace(/\D/g,"").slice(-10);
          const password=String(body.password||"");
          const upi=String(body.upiId||"").trim().slice(0,120);
          const vehicle=String(body.vehicle||"").trim().slice(0,80);
          if(!name||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||phone.length!==10||password.length<10||!upi||!vehicle||body.agreementAccepted!==true||body.privacyPolicyAccepted!==true)
            return response({success:false,message:"Name, email, 10-digit phone, password, UPI, vehicle and accepted agreements are required"},400);
          const id=crypto.randomUUID(),salt=crypto.getRandomValues(new Uint8Array(16));
          const hash=await hashPassword(password,salt),stored=b64(salt)+":"+b64(hash);
          const now=new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare("INSERT INTO users (id,email,password_hash,name,phone,role,status) VALUES (?,?,?,?,?,'rider','active')").bind(id,email,stored,name,phone),
            env.DB.prepare("INSERT INTO rider_profiles (rider_id,vehicle_type,upi_id,approved,online,suspended,kyc_status) VALUES (?,?,?,0,0,0,'pending')").bind(id,vehicle,upi),
            env.DB.prepare("INSERT INTO rider_agreement_acceptances (id,rider_id,agreement_version,agreement_hash,accepted_at) VALUES (?,?,?,?,?)").bind(crypto.randomUUID(),id,String(body.agreementAcceptedVersion||"1.0"),String(body.agreementAcceptedHash||""),now)
          ]);
          const user={id,email,name,role:"rider",token_version:0};
          const token=await makeToken(user,env.JWT_SECRET);
          return response({success:true,token,expiresIn:7200,user:{id,uid:id,email,name,role:"rider",approved:false}},201);
        } catch(error) {
          if(String(error.message||"").toLowerCase().includes("unique")) return response({success:false,message:"Email already registered"},409);
          return response({success:false,message:"Rider registration failed"},500);
        }
      }
    }
    // CUSTOMER REGISTRATION
    if (url.pathname === "/api/auth/register" && request.method === "POST") {
      try {
        const body = await request.json();

        const name = String(body.name || "").trim();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const phone = String(body.phone || "").trim();

        if (!name || !email || password.length < 10) {
          return response({
            success: false,
            message: "Name, valid email and password of at least 10 characters required"
          }, 400);
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return response({ success: false, message: "Invalid email" }, 400);
        }

        if (name.length > 100 || email.length > 254 || phone.length > 20) {
          return response({ success: false, message: "Input too long" }, 400);
        }

        const id = crypto.randomUUID();
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const passwordHash = await hashPassword(password, salt);

        const storedHash = b64(salt) + ":" + b64(passwordHash);

        await env.DB.prepare(`
          INSERT INTO users
          (id, email, password_hash, name, phone, role, status)
          VALUES (?, ?, ?, ?, ?, 'customer', 'active')
        `).bind(id, email, storedHash, name, phone || null).run();

        return response({
          success: true,
          message: "Customer registered successfully",
          userId: id
        }, 201);

      } catch (error) {
        if (error.message && error.message.toLowerCase().includes("unique")) {
          return response({
            success: false,
            message: "Email already registered"
          }, 409);
        }

        return response({
          success: false,
          message: "Registration failed"
        }, 500);
      }
    }

    // CUSTOMER LOGIN
    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      try {
        const body = await request.json();

        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");

        if (!email || !password || password.length > 128) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const user = await env.DB.prepare(`
          SELECT id, email, password_hash, name, role, status, token_version
          FROM users WHERE email = ?
        `).bind(email).first();

        if (!user || !user.password_hash ||
            user.status !== "active") {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const [saltText, hashText] = user.password_hash.split(":");

        if (!saltText || !hashText) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const calculated = await hashPassword(password, unb64(saltText));
        const stored = unb64(hashText);

        if (calculated.length !== stored.length) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        let difference = 0;
        for (let i = 0; i < calculated.length; i++) {
          difference |= calculated[i] ^ stored[i];
        }

        if (difference !== 0) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const token = await makeToken(user, env.JWT_SECRET);

        return response({
          success: true,
          token,
          expiresIn: 7200,
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role
          }
        });

      } catch {
        return response({ success: false, message: "Login failed" }, 500);
      }
    }

    // AUTHENTICATED USER PROFILE
   if (url.pathname === "/api/auth/me" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  return response({
    success: true,
    user: authResult.user
  });
}if (url.pathname === "/api/admin/test" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["admin"]);

  if (roleError) {
    return roleError;
  }

  return response({
    success: true,
    message: "Admin access verified",
    role: authResult.user.role
  });
}

// ADMIN: RESET RIDER PASSWORD. The new password is supplied by the Admin,
// hashed with the same PBKDF2 format as login, and never returned by the API.
if (url.pathname === "/api/admin/riders/reset-password" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();
    const riderId = String(body.riderId || "").trim();
    const newPassword = String(body.newPassword || "");

    if (!riderId || newPassword.length < 12 || newPassword.length > 128) {
      return response({ success: false, message: "riderId and a new password of 12 to 128 characters are required" }, 400);
    }

    const rider = await env.DB.prepare(
      "SELECT id, role, status FROM users WHERE id = ? LIMIT 1"
    ).bind(riderId).first();

    if (!rider || rider.role !== "rider") {
      return response({ success: false, message: "Rider account not found" }, 404);
    }
    if (rider.status !== "active") {
      return response({ success: false, message: "Rider account is inactive; activate it before resetting its password" }, 409);
    }

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const passwordHash = await hashPassword(newPassword, salt);
    const storedHash = b64(salt) + ":" + b64(passwordHash);

    const update = await env.DB.prepare(`
      UPDATE users
      SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1
      WHERE id = ? AND role = 'rider'
    `).bind(storedHash, riderId).run();

    if (!update.success || (update.meta && update.meta.changes === 0)) {
      return response({ success: false, message: "Password reset was not applied" }, 500);
    }

    return response({
      success: true,
      message: "Rider password reset successfully. Existing rider sessions have been revoked; sign in with the new password."
    });
  } catch (error) {
    return response({ success: false, message: "Could not reset rider password" }, 500);
  }
}

// ADMIN: VIEW RIDER EARNINGS
if (
  url.pathname === "/api/admin/rider-earnings" &&
  request.method === "GET"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const result = await env.DB.prepare(`
      SELECT
        de.id,
        de.rider_id,
        u.name AS rider_name,
        u.email AS rider_email,
        de.order_id,
        de.amount_paise,
        de.status,
        de.created_at
      FROM delivery_earnings de
      JOIN users u ON u.id = de.rider_id
      ORDER BY de.created_at DESC
      LIMIT 100
    `).all();

    return response({
      success: true,
      earnings: result.results || [],
      count: (result.results || []).length
    });
  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch rider earnings"
    }, 500);
  }
}
// ADMIN: CREATE STORE OWNER
if (
  url.pathname === "/api/admin/create-store-owner" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) {
    return roleError;
  }

  try {
    const body = await request.json();

    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const phone = String(body.phone || "").trim();
    const password = String(body.password || "");

    if (!name || !email || password.length < 10) {
      return response({
        success: false,
        message: "Name, valid email and password of at least 10 characters required"
      }, 400);
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return response({
        success: false,
        message: "Invalid email"
      }, 400);
    }

    const id = crypto.randomUUID();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const passwordHash = await hashPassword(password, salt);
    const storedHash = b64(salt) + ":" + b64(passwordHash);

    await env.DB.prepare(`
      INSERT INTO users
      (id, email, password_hash, name, phone, role, status)
      VALUES (?, ?, ?, ?, ?, 'store', 'active')
    `).bind(
      id, email, storedHash, name, phone
    ).run();

    return response({
      success: true,
      message: "Store owner account created",
      userId: id,
      role: "store"
    }, 201);

  } catch (error) {
    return response({
      success: false,
      message: "Account creation failed"
    }, 500);
  }
}
// STORE: CREATE STORE PROFILE
if (url.pathname === "/api/store/profile" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) {
    return roleError;
  }

  try {
    const body = await request.json();

    const name = String(body.name || "").trim();
    const address = String(body.address || "").trim();
    const latitude = body.latitude == null ? null : Number(body.latitude);
    const longitude = body.longitude == null ? null : Number(body.longitude);

    if (!name || !address) {
      return response({
        success: false,
        message: "Store name and address are required"
      }, 400);
    }

    const existing = await env.DB.prepare(
      "SELECT id FROM stores WHERE owner_id = ?"
    ).bind(authResult.user.id).first();

    if (existing) {
      return response({
        success: false,
        message: "Store profile already exists",
        storeId: existing.id
      }, 409);
    }

    const storeId = crypto.randomUUID();

    await env.DB.prepare(`
      INSERT INTO stores
      (id, owner_id, name, address, latitude, longitude, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
    `).bind(
      storeId,
      authResult.user.id,
      name,
      address,
      latitude,
      longitude
    ).run();

    return response({
      success: true,
      message: "Store profile created",
      storeId,
      status: "pending"
    }, 201);

  } catch (error) {
    return response({
      success: false,
      message: "Store profile creation failed"
    }, 500);
  }
}
// STORE: GET OWN PROFILE
if (url.pathname === "/api/store/profile" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) {
    return roleError;
  }

  try {
    const store = await env.DB.prepare(`
      SELECT id, owner_id, name, address, latitude, longitude, status, created_at
      FROM stores
      WHERE owner_id = ?
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!store) {
      return response({
        success: false,
        message: "Store profile not found"
      }, 404);
    }

    return response({
      success: true,
      store: store
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch store profile"
    }, 500);
  }
}
// STORE: UPDATE OWN PROFILE
if (url.pathname === "/api/store/profile" && request.method === "PUT") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"
