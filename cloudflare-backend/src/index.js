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

    // RIDER PASSWORD RESET REQUEST: log a support ticket without revealing whether
    // an email exists. Admin verifies the rider offline before resetting credentials.
    if (url.pathname === "/api/auth/forgot-password" && request.method === "POST") {
      try {
        const body = await request.json();
        const email = String(body.email || "").trim().toLowerCase();
        if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {
          return response({ success: false, message: "Enter a valid email address." }, 400);
        }
        const rider = await env.DB.prepare(
          "SELECT id, name, phone FROM users WHERE lower(email) = ? AND role = 'rider' LIMIT 1"
        ).bind(email).first();
        if (rider) {
          await env.DB.prepare(`
            INSERT INTO rider_feedback
              (id, rider_id, name, phone, subject, message, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'open', CURRENT_TIMESTAMP)
          `).bind(
            crypto.randomUUID(),
            rider.id,
            rider.name || "Rider",
            rider.phone || "",
            "Password reset request",
            "Rider requested password reset. Verify identity before admin reset."
          ).run();
        }
        return response({
          success: true,
          message: "If a rider account exists, a password reset request has been sent to Admin support."
        });
      } catch (error) {
        return response({ success: false, message: "Could not submit password reset request." }, 500);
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

// ADMIN: UPDATE RIDER PROFILE AND OPERATIONAL APPROVAL IN D1.
if (url.pathname === "/api/admin/riders/update" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();
    const riderId = String(body.riderId || "").trim();
    if (!riderId || typeof body.approved !== "boolean" ||
        typeof body.suspended !== "boolean") {
      return response({ success: false, message: "riderId, approved and suspended are required" }, 400);
    }

    const rider = await env.DB.prepare(
      "SELECT id FROM users WHERE id = ? AND role = 'rider' LIMIT 1"
    ).bind(riderId).first();
    if (!rider) return response({ success: false, message: "Rider account not found" }, 404);

    const name = String(body.name || "").trim().slice(0, 100);
    const phone = String(body.phone || "").replace(/[^0-9+]/g, "").slice(0, 20);
    const vehicle = String(body.vehicle || "").trim().slice(0, 80);
    const upiId = String(body.upiId || "").trim().slice(0, 120);
    const adminNote = String(body.adminNote || "").trim().slice(0, 500);
    const approved = body.approved ? 1 : 0;
    const suspended = body.suspended ? 1 : 0;
    const online = suspended ? 0 : (body.online === true ? 1 : 0);

    const result = await env.DB.batch([
      env.DB.prepare(
        "UPDATE users SET name = ?, phone = ? WHERE id = ? AND role = 'rider'"
      ).bind(name, phone, riderId),
      env.DB.prepare(
        "UPDATE rider_profiles SET vehicle_type = ?, upi_id = ?, approved = ?, online = ?, suspended = ?, admin_note = ?, updated_at = CURRENT_TIMESTAMP WHERE rider_id = ?"
      ).bind(vehicle, upiId, approved, online, suspended, adminNote, riderId)
    ]);

    if (!result?.[0]?.success || !result?.[1]?.success ||
        (result?.[1]?.meta && result[1].meta.changes === 0)) {
      return response({ success: false, message: "Rider profile update was not applied" }, 500);
    }

    return response({
      success: true,
      message: approved
        ? "Rider approved and profile saved in Cloudflare D1."
        : "Rider approval updated and profile saved in Cloudflare D1.",
      rider: { id: riderId, approved: approved === 1, online: online === 1, suspended: suspended === 1 }
    });
  } catch (error) {
    return response({ success: false, message: "Could not update rider profile" }, 500);
  }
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

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();

    const name = String(body.name || "").trim();
    const address = String(body.address || "").trim();
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);

    if (!name || !address || name.length > 150 || address.length > 500) {
      return response({
        success: false,
        message: "Valid store name and address required"
      }, 400);
    }

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 ||
      longitude < -180 || longitude > 180
    ) {
      return response({
        success: false,
        message: "Valid latitude and longitude required"
      }, 400);
    }

    const result = await env.DB.prepare(`
      UPDATE stores
      SET name = ?, address = ?, latitude = ?, longitude = ?
      WHERE owner_id = ?
    `).bind(
      name,
      address,
      latitude,
      longitude,
      authResult.user.id
    ).run();

    if (result.meta.changes === 0) {
      return response({
        success: false,
        message: "Store profile not found"
      }, 404);
    }

    return response({
      success: true,
      message: "Store profile updated"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Store profile update failed"
    }, 500);
  }
}
// STORE: PRODUCT MANAGEMENT
const productPath = url.pathname;
const productPrefix = "/api/store/products";

if (
  productPath === productPrefix ||
  productPath.startsWith(productPrefix + "/")
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const store = await env.DB.prepare(
      "SELECT id FROM stores WHERE owner_id = ? AND status = 'active' LIMIT 1"
    ).bind(authResult.user.id).first();

    if (!store) {
      return response({
        success: false,
        message: "Active store not found"
      }, 404);
    }

    // GET: LIST STORE PRODUCTS
    if (productPath === productPrefix && request.method === "GET") {
      const result = await env.DB.prepare(`
        SELECT id, name, description, price_paise, stock, image_key, active, created_at
        FROM products
        WHERE store_id = ? AND active = 1
        ORDER BY created_at DESC
      `).bind(store.id).all();

      return response({
        success: true,
        products: result.results
      });
    }

    // POST: ADD PRODUCT
    if (productPath === productPrefix && request.method === "POST") {
      const body = await request.json();

      const name = String(body.name || "").trim();
      const description = String(body.description || "").trim();
      const price = Number(body.price);
      const stock = Number(body.stock);
      const imageKey = String(body.image_key || "").trim();

      if (
        !name || name.length > 150 ||
        !Number.isFinite(price) || price <= 0 ||
        !Number.isInteger(stock) || stock < 0 ||
        description.length > 2000 ||
        imageKey.length > 500
      ) {
        return response({
          success: false,
          message: "Valid name, price and stock required"
        }, 400);
      }

      const id = crypto.randomUUID();
      const pricePaise = Math.round(price * 100);

      await env.DB.prepare(`
        INSERT INTO products
        (id, store_id, name, description, price_paise, stock, image_key, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      `).bind(
        id, store.id, name, description,
        pricePaise, stock, imageKey || null
      ).run();

      return response({
        success: true,
        message: "Product added successfully",
        productId: id
      }, 201);
    }

    const productId = productPath.slice(productPrefix.length + 1);

    if (!productId || productId.includes("/")) {
      return response({
        success: false,
        message: "Invalid product ID"
      }, 400);
    }

    // PUT: UPDATE PRODUCT
    if (request.method === "PUT") {
      const body = await request.json();

      const name = String(body.name || "").trim();
      const description = String(body.description || "").trim();
      const price = Number(body.price);
      const stock = Number(body.stock);
      const imageKey = String(body.image_key || "").trim();

      if (
        !name || name.length > 150 ||
        !Number.isFinite(price) || price <= 0 ||
        !Number.isInteger(stock) || stock < 0 ||
        description.length > 2000 ||
        imageKey.length > 500
      ) {
        return response({
          success: false,
          message: "Valid name, price and stock required"
        }, 400);
      }

      const result = await env.DB.prepare(`
        UPDATE products
        SET name = ?, description = ?, price_paise = ?,
            stock = ?, image_key = ?
        WHERE id = ? AND store_id = ? AND active = 1
      `).bind(
        name, description, Math.round(price * 100),
        stock, imageKey || null, productId, store.id
      ).run();

      if (result.meta.changes === 0) {
        return response({
          success: false,
          message: "Product not found"
        }, 404);
      }

      return response({
        success: true,
        message: "Product updated successfully"
      });
    }

    // DELETE: DEACTIVATE PRODUCT
    if (request.method === "DELETE") {
      const result = await env.DB.prepare(`
        UPDATE products
        SET active = 0
        WHERE id = ? AND store_id = ? AND active = 1
      `).bind(productId, store.id).run();

      if (result.meta.changes === 0) {
        return response({
          success: false,
          message: "Product not found"
        }, 404);
      }

      return response({
        success: true,
        message: "Product deactivated successfully"
      });
    }

    return response({
      success: false,
      message: "Method not allowed"
    }, 405);

  } catch (error) {
    return response({
      success: false,
      message: "Product operation failed"
    }, 500);
  }
}

// CUSTOMER: CREATE ORDER
if (
  url.pathname === "/api/orders" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["customer"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();

    const storeId = String(body.store_id || "").trim();
    const items = body.items;
    const deliveryLatitude = Number(body.delivery_latitude);
    const deliveryLongitude = Number(body.delivery_longitude);

    if (
      !storeId ||
      !Array.isArray(items) ||
      items.length === 0 ||
      items.length > 30
    ) {
      return response({
        success: false,
        message: "Valid store ID and order items required"
      }, 400);
    }
if (
  !Number.isFinite(deliveryLatitude) ||
  !Number.isFinite(deliveryLongitude) ||
  deliveryLatitude < -90 ||
  deliveryLatitude > 90 ||
  deliveryLongitude < -180 ||
  deliveryLongitude > 180
) {
  return response({
    success: false,
    message: "Valid delivery location is required"
  }, 400);
}

    // Verify active store
    const store = await env.DB.prepare(`
      SELECT id FROM stores
      WHERE id = ? AND status = 'active'
      LIMIT 1
    `).bind(storeId).first();

    if (!store) {
      return response({
        success: false,
        message: "Store not found or inactive"
      }, 404);
    }

    // Combine duplicate product IDs
    const quantities = new Map();

    for (const item of items) {
      const productId = String(item.product_id || "").trim();
      const quantity = Number(item.quantity);

      if (
        !productId ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > 100
      ) {
        return response({
          success: false,
          message: "Invalid product ID or quantity"
        }, 400);
      }

      quantities.set(
        productId,
        (quantities.get(productId) || 0) + quantity
      );
    }

    const orderItems = [];
    let subtotalPaise = 0;

    // Read trusted prices from database
    for (const [productId, quantity] of quantities) {
      const product = await env.DB.prepare(`
        SELECT id, name, price_paise, stock
        FROM products
        WHERE id = ?
          AND store_id = ?
          AND active = 1
        LIMIT 1
      `).bind(productId, storeId).first();

      if (!product) {
        return response({
          success: false,
          message: "Product not found or inactive",
          productId
        }, 404);
      }

      if (product.stock < quantity) {
        return response({
          success: false,
          message: "Insufficient product stock",
          product: product.name,
          availableStock: product.stock
        }, 409);
      }

      const lineTotal = product.price_paise * quantity;

      if (!Number.isSafeInteger(lineTotal)) {
        return response({
          success: false,
          message: "Invalid product price"
        }, 400);
      }

      subtotalPaise += lineTotal;

      orderItems.push({
        productId: product.id,
        name: product.name,
        quantity,
        unitPrice: product.price_paise
      });
    }

    if (!Number.isSafeInteger(subtotalPaise)) {
      return response({
        success: false,
        message: "Order total is invalid"
      }, 400);
    }

    // Delivery fee: temporarily zero
    const deliveryFeePaise = 0;
    const totalPaise = subtotalPaise + deliveryFeePaise;

    const orderId = crypto.randomUUID();
    const now = new Date().toISOString();

    const statements = [];

    statements.push(env.DB.prepare(`
      INSERT INTO orders (
        id, customer_id, store_id, rider_id,
        status, subtotal_paise, delivery_fee_paise,
        total_paise, payment_status, payment_method,
        pickup_code_hash, delivery_latitude, delivery_longitude, created_at, updated_at
      )
      VALUES (?, ?, ?, NULL, 'pending', ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?, ?)
    `).bind(
      orderId,
      authResult.user.id,
      storeId,
      subtotalPaise,
      deliveryFeePaise,
      totalPaise,
      deliveryLatitude,
      deliveryLongitude,
      now,
      now
    ));

    for (const item of orderItems) {
      statements.push(env.DB.prepare(`
        INSERT INTO order_items (
          id, order_id, product_id,
          product_name, quantity, unit_price_paise
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(
        crypto.randomUUID(),
        orderId,
        item.productId,
        item.name,
        item.quantity,
        item.unitPrice
      ));
    }

    // Save order and all items in one D1 batch
    await env.DB.batch(statements);

    return response({
      success: true,
      message: "Order created successfully",
      order: {
        id: orderId,
        status: "pending",
        subtotal_paise: subtotalPaise,
        delivery_fee_paise: deliveryFeePaise,
        total_paise: totalPaise,
        payment_status: "pending",
        items: orderItems
      }
    }, 201);

  } catch (error) {
    return response({
      success: false,
      message: "Order creation failed"
    }, 500);
  }
}

// CUSTOMER: ORDER HISTORY
if (
  url.pathname === "/api/orders" &&
  request.method === "GET"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["customer"]);
  if (roleError) return roleError;

  try {
    const result = await env.DB.prepare(`
      SELECT
        id,
        store_id,
        status,
        subtotal_paise,
        delivery_fee_paise,
        total_paise,
        payment_status,
        payment_method,
        created_at,
        updated_at
      FROM orders
      WHERE customer_id = ?
      ORDER BY created_at DESC
      LIMIT 50
    `).bind(authResult.user.id).all();

    const orders = [];

    for (const order of result.results || []) {
      const itemResult = await env.DB.prepare(`
        SELECT
          product_id,
          product_name,
          quantity,
          unit_price_paise
        FROM order_items
        WHERE order_id = ?
      `).bind(order.id).all();

      orders.push({
        ...order,
        items: itemResult.results || []
      });
    }

    return response({
      success: true,
      count: orders.length,
      orders
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch order history"
    }, 500);
  }
}

// STORE: VIEW OWN ORDERS
if (
  url.pathname === "/api/store/orders" &&
  request.method === "GET"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const store = await env.DB.prepare(`
      SELECT id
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

    const result = await env.DB.prepare(`
      SELECT
        id,
        customer_id,
        status,
        subtotal_paise,
        delivery_fee_paise,
        total_paise,
        payment_status,
        payment_method,
        created_at,
        updated_at
      FROM orders
      WHERE store_id = ?
      ORDER BY created_at DESC
      LIMIT 100
    `).bind(store.id).all();

    const orders = [];

    for (const order of result.results || []) {
      const itemResult = await env.DB.prepare(`
        SELECT
          product_id,
          product_name,
          quantity,
          unit_price_paise
        FROM order_items
        WHERE order_id = ?
      `).bind(order.id).all();

      orders.push({
        ...order,
        items: itemResult.results || []
      });
    }

    return response({
      success: true,
      count: orders.length,
      orders
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch store orders"
    }, 500);
  }
}

 // STORE: MARK ORDER READY FOR PICKUP
if (
  url.pathname === "/api/store/orders/ready-for-pickup" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();

    if (!orderId) {
      return response({
        success: false,
        message: "Order ID is required"
      }, 400);
    }

    const store = await env.DB.prepare(`
      SELECT id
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

    const order = await env.DB.prepare(`
      SELECT id, status
      FROM orders
      WHERE id = ? AND store_id = ?
      LIMIT 1
    `).bind(orderId, store.id).first();

    if (!order) {
      return response({
        success: false,
        message: "Order not found"
      }, 404);
    }

    if (!["confirmed", "preparing"].includes(order.status)) {
      return response({
        success: false,
        message: "Order must be confirmed or preparing before marking ready",
        current_status: order.status
      }, 409);
    }

    const now = new Date().toISOString();

let pickupHash = 0;
for (const ch of orderId) pickupHash = (Math.imul(pickupHash, 31) + ch.charCodeAt(0)) | 0;
const pickupCode = String((pickupHash === -2147483648 ? 0 : Math.abs(pickupHash)) % 9000 + 1000);

const hashBuffer = await crypto.subtle.digest(
  "SHA-256",
  new TextEncoder().encode(pickupCode)
);

const pickupCodeHash = Array.from(new Uint8Array(hashBuffer))
  .map(b => b.toString(16).padStart(2, "0"))
  .join("");

const update = await env.DB.prepare(`
  UPDATE orders
  SET status = 'ready_for_pickup',
      pickup_code_hash = ?,
      updated_at = ?
  WHERE id = ?
    AND store_id = ?
    AND status = ?
`).bind(
  pickupCodeHash,
  now,
  orderId,
  store.id,
  order.status
).run();
    if (update.meta.changes !== 1) {
      return response({
        success: false,
        message: "Order status changed. Refresh and try again."
      }, 409);
    }

    await env.DB.prepare(`
      INSERT INTO order_events
      (id, order_id, actor_id, old_status, new_status, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      orderId,
      authResult.user.id,
      order.status,
      "ready_for_pickup",
      "Store marked order ready for pickup",
      now
    ).run();

    return response({
      success: true,
      message: "Order marked Ready for Pickup",
      order_id: orderId,
      status: "ready_for_pickup",
      pickup_code: pickupCode
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not update order status"
    }, 500);
  }
}
// RIDER: VERIFY PICKUP CODE
if (
  url.pathname === "/api/rider/verify-pickup" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();
    const pickupCode = String(body.pickup_code || "").trim();

    if (!orderId || !/^\d{4}$/.test(pickupCode)) {
      return response({
        success: false,
        message: "Valid order ID and 6-digit pickup code required"
      }, 400);
    }

    const order = await env.DB.prepare(`
      SELECT id, store_id, rider_id, status, pickup_code_hash
      FROM orders
      WHERE id = ?
        AND rider_id = ?
      LIMIT 1
    `).bind(orderId, authResult.user.id).first();

    if (!order) {
      return response({
        success: false,
        message: "Order is not assigned to your rider account"
      }, 403);
    }

    if (order.status !== "ready_for_pickup") {
      return response({
        success: false,
        message: "Order not ready for pickup"
      }, 409);
    }

    if (!order.pickup_code_hash) {
      return response({
        success: false,
        message: "Pickup code unavailable"
      }, 400);
    }

    const hashBuffer = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(pickupCode)
    );

    const submittedHash = Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");

    if (submittedHash !== order.pickup_code_hash) {
      return response({
        success: false,
        message: "Incorrect pickup code"
      }, 403);
    }

    const now = new Date().toISOString();

    const update = await env.DB.prepare(`
      UPDATE orders
      SET status = 'picked_up',
          pickup_code_hash = NULL,
          updated_at = ?
      WHERE id = ?
        AND rider_id = ?
        AND status = 'ready_for_pickup'
        AND pickup_code_hash = ?
    `).bind(
      now,
      orderId,
      authResult.user.id,
      order.pickup_code_hash
    ).run();

    if (update.meta.changes !== 1) {
      return response({
        success: false,
        message: "Order already picked up or changed"
      }, 409);
    }

    await env.DB.prepare(`
      INSERT INTO order_events
      (id, order_id, actor_id, old_status, new_status, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      orderId,
      authResult.user.id,
      "ready_for_pickup",
      "picked_up",
      "Pickup code verified by rider",
      now
    ).run();

    return response({
      success: true,
      message: "Pickup verified successfully",
      order_id: orderId,
      status: "picked_up"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not verify pickup code"
    }, 500);
  }
}
// RIDER: MARK ORDER DELIVERED
if (
  url.pathname === "/api/rider/complete-delivery" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();

    if (!orderId) {
      return response({
        success: false,
        message: "Order ID is required"
      }, 400);
    }
const deliveryInfo = await env.DB.prepare(`
  SELECT o.delivery_latitude, o.delivery_longitude,
         s.latitude AS store_latitude,
         s.longitude AS store_longitude
  FROM orders o
  JOIN stores s ON s.id = o.store_id
  WHERE o.id = ? AND o.rider_id = ?
    AND o.status = 'picked_up'
  LIMIT 1
`).bind(orderId, authResult.user.id).first();

if (!deliveryInfo) {
  return response({
    success: false,
    message: "Order location not found"
  }, 404);
}

const settings = await env.DB.prepare(`
  SELECT key, value FROM app_settings
  WHERE key IN (
    'rider_earning_minimum_paise',
    'rider_earning_included_km',
    'rider_earning_extra_per_km_paise'
  )
`).all();

const earningSettings = {};
for (const item of settings.results || []) {
  earningSettings[item.key] = Number(item.value);
}

const toRad = value => value * Math.PI / 180;
const dLat = toRad(
  deliveryInfo.delivery_latitude - deliveryInfo.store_latitude
);
const dLon = toRad(
  deliveryInfo.delivery_longitude - deliveryInfo.store_longitude
);

const a =
  Math.sin(dLat / 2) ** 2 +
  Math.cos(toRad(deliveryInfo.store_latitude)) *
  Math.cos(toRad(deliveryInfo.delivery_latitude)) *
  Math.sin(dLon / 2) ** 2;

const distanceKm = 6371 * 2 *
  Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

const minimumPaise =
  earningSettings.rider_earning_minimum_paise ?? 2000;
const includedKm =
  earningSettings.rider_earning_included_km ?? 2;
const extraPerKmPaise =
  earningSettings.rider_earning_extra_per_km_paise ?? 600;

const extraKm = Math.ceil(Math.max(0, distanceKm - includedKm));
const riderEarningPaise = minimumPaise + extraKm * extraPerKmPaise;

    const now = new Date().toISOString();

    const update = await env.DB.prepare(`
      UPDATE orders
      SET status = 'delivered',
          updated_at = ?
      WHERE id = ?
        AND rider_id = ?
        AND status = 'picked_up'
    `).bind(
      now,
      orderId,
      authResult.user.id
    ).run();

    if (update.meta.changes !== 1) {
      return response({
        success: false,
        message: "Order not assigned to you or not picked up"
      }, 409);
    }
await env.DB.prepare(`
  INSERT INTO delivery_earnings
  (id, rider_id, order_id, amount_paise, status, created_at)
  VALUES (?, ?, ?, ?, 'pending', ?)
`).bind(
  crypto.randomUUID(),
  authResult.user.id,
  orderId,
  riderEarningPaise,
  now
).run();
    await env.DB.prepare(`
      INSERT INTO order_events
      (id, order_id, actor_id, old_status, new_status, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      orderId,
      authResult.user.id,
      "picked_up",
      "delivered",
      "Rider marked order delivered",
      now
    ).run();

    return response({
      success: true,
      message: "Order delivered successfully",
      order_id: orderId,
      status: "delivered"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not complete delivery"
    }, 500);
  }
}
// RIDER: UPDATE BASIC PROFILE DETAILS (Cloudflare D1)
if (url.pathname === "/api/rider/profile" && request.method === "PUT") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const name = String(body.name || "").trim().slice(0, 80);
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    const upiId = String(body.upi_id || "").trim().slice(0, 120);
    const vehicleType = String(body.vehicle_type || "").trim().slice(0, 40);
    const vehicleNumber = String(body.vehicle_number || "").trim().toUpperCase().slice(0, 24);
    if (!name || phone.length !== 10 || !upiId || !vehicleType) {
      return response({ success: false, message: "Name, valid 10-digit phone, UPI ID and vehicle type are required" }, 400);
    }
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET name = ?, phone = ? WHERE id = ? AND role = 'rider'").bind(name, phone, authResult.user.id),
      env.DB.prepare("INSERT OR IGNORE INTO rider_profiles (rider_id) VALUES (?)").bind(authResult.user.id),
      env.DB.prepare("UPDATE rider_profiles SET vehicle_type = ?, vehicle_number = ?, upi_id = ?, updated_at = ? WHERE rider_id = ?").bind(vehicleType, vehicleNumber || null, upiId, now, authResult.user.id)
    ]);
    return response({ success: true, message: "Rider profile updated. It is now visible in Admin Panel." });
  } catch (error) {
    return response({ success: false, message: "Could not update rider profile" }, 500);
  }
}

// RIDER: GET OWN PROFILE (users + rider_profiles)
if (url.pathname === "/api/rider/profile" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;

  try {
    // Safe for older rider accounts created before rider_profiles existed.
    await env.DB.prepare(`
      INSERT OR IGNORE INTO rider_profiles (rider_id)
      VALUES (?)
    `).bind(authResult.user.id).run();

    const rider = await env.DB.prepare(`
      SELECT
        u.id,
        u.name,
        u.email,
        u.phone,
        u.role,
        u.status,
        u.created_at,
        u.current_latitude,
        u.current_longitude,
        rp.vehicle_type,
        rp.vehicle_number,
        rp.upi_id,
        rp.approved,
        rp.online,
        rp.suspended,
        rp.admin_note,
        rp.rating_avg,
        rp.rating_count,
        rp.kyc_status,
        rp.kyc_document_key,
        rp.created_at AS profile_created_at,
        rp.updated_at AS profile_updated_at
      FROM users u
      LEFT JOIN rider_profiles rp ON rp.rider_id = u.id
      WHERE u.id = ? AND u.role = 'rider'
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!rider) {
      return response({ success: false, message: "Rider profile not found" }, 404);
    }

    return response({ success: true, rider });
  } catch (error) {
    return response({ success: false, message: "Could not fetch rider profile" }, 500);
  }
}

// RIDER: LIST ONLY THIS RIDER'S ACTIVE ASSIGNED ORDERS
if (url.pathname === "/api/rider/orders" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    const result = await env.DB.prepare(`
      SELECT o.id, o.customer_id, cu.name AS customer_name,
        cu.phone AS customer_phone, o.store_id, s.name AS store_name,
        s.address AS store_address, s.latitude AS store_latitude,
        s.longitude AS store_longitude, o.rider_id, o.status,
        o.subtotal_paise, o.delivery_fee_paise, o.total_paise,
        o.payment_status, o.payment_method, o.created_at, o.updated_at,
        o.delivery_latitude, o.delivery_longitude
      FROM orders o
      LEFT JOIN users cu ON cu.id = o.customer_id
      LEFT JOIN stores s ON s.id = o.store_id
      WHERE o.rider_id = ?
        AND LOWER(o.status) NOT IN ('delivered', 'cancelled')
      ORDER BY o.created_at DESC
      LIMIT ?
    `).bind(authResult.user.id, limit).all();

    const orders = [];
    for (const order of (result.results || [])) {
      const itemResult = await env.DB.prepare(`
        SELECT product_id, product_name, quantity, unit_price_paise
        FROM order_items WHERE order_id = ?
      `).bind(order.id).all();
      orders.push({ ...order, items: itemResult.results || [] });
    }

    return response({ success: true, count: orders.length, orders });
  } catch (error) {
    return response({ success: false, message: "Could not fetch rider orders" }, 500);
  }
}

// RIDER: GET OWN EARNINGS ONLY
if (url.pathname === "/api/rider/earnings" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    const result = await env.DB.prepare(`
      SELECT de.id, de.order_id, de.amount_paise, de.status, de.created_at,
        o.store_id, s.name AS store_name
      FROM delivery_earnings de
      LEFT JOIN orders o ON o.id = de.order_id
      LEFT JOIN stores s ON s.id = o.store_id
      WHERE de.rider_id = ?
      ORDER BY de.created_at DESC
      LIMIT ?
    `).bind(authResult.user.id, limit).all();

    const totals = await env.DB.prepare(`
      SELECT COALESCE(SUM(amount_paise), 0) AS total_paise,
        COALESCE(SUM(CASE WHEN LOWER(status) = 'pending' THEN amount_paise ELSE 0 END), 0) AS pending_paise,
        COALESCE(SUM(CASE WHEN LOWER(status) = 'paid' THEN amount_paise ELSE 0 END), 0) AS paid_paise,
        COUNT(*) AS delivery_count
      FROM delivery_earnings WHERE rider_id = ?
    `).bind(authResult.user.id).first();

    return response({
      success: true,
      totals: totals || { total_paise: 0, pending_paise: 0, paid_paise: 0, delivery_count: 0 },
      count: (result.results || []).length,
      earnings: result.results || []
    });
  } catch (error) {
    return response({ success: false, message: "Could not fetch rider earnings" }, 500);
  }
}

// RIDER: UPDATE LIVE LOCATION
if (
  url.pathname === "/api/rider/location" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const body = await request.json();
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 ||
      longitude < -180 || longitude > 180
    ) {
      return response({
        success: false,
        message: "Invalid GPS coordinates"
      }, 400);
    }

    await env.DB.prepare(`
      UPDATE users
      SET current_latitude = ?,
          current_longitude = ?
      WHERE id = ? AND role = 'rider'
    `).bind(
      latitude,
      longitude,
      authResult.user.id
    ).run();
    const seenAt = new Date().toISOString();
    await env.DB.prepare("UPDATE rider_profiles SET last_seen = ?, gps_accuracy = ?, updated_at = ? WHERE rider_id = ?").bind(seenAt, body.accuracy == null ? null : Number(body.accuracy), seenAt, authResult.user.id).run();

    return response({
      success: true,
      message: "Rider location updated"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not update rider location"
    }, 500);
  }
}

    // PHASE 11: RIDER PAYOUT REQUESTS
    if (url.pathname === "/api/rider/payouts" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;
      try {
        if (request.method === "GET") {
          const [items, balance] = await Promise.all([
            env.DB.prepare(`SELECT id, amount_paise, upi_id_snapshot, status, rider_note, admin_note, reviewed_at, paid_at, payment_reference, created_at, updated_at FROM rider_payout_requests WHERE rider_id = ? ORDER BY created_at DESC LIMIT 100`).bind(authResult.user.id).all(),
            env.DB.prepare(`SELECT COALESCE(SUM(de.amount_paise),0) AS available_paise FROM delivery_earnings de LEFT JOIN rider_payout_allocations a ON a.earning_id = de.id WHERE de.rider_id = ? AND LOWER(de.status) = 'pending' AND a.id IS NULL`).bind(authResult.user.id).first()
          ]);
          return response({ success: true, payouts: items.results || [], available_paise: balance?.available_paise || 0 });
        }
        const body = await request.json();
        const amountPaise = Number(body.amount_paise);
        const note = String(body.rider_note || "").trim();
        if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 100000000 || note.length > 500) {
          return response({ success: false, message: "A valid amount_paise and note up to 500 characters are required" }, 400);
        }
        const profile = await env.DB.prepare("SELECT upi_id FROM rider_profiles WHERE rider_id = ? LIMIT 1").bind(authResult.user.id).first();
        const upi = String(profile?.upi_id || "").trim();
        if (!upi || upi.length > 120 || !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(upi)) {
          return response({ success: false, message: "Add a valid payout UPI ID in your rider profile first" }, 409);
        }
        const eligible = await env.DB.prepare(`SELECT de.id, de.amount_paise FROM delivery_earnings de LEFT JOIN rider_payout_allocations a ON a.earning_id = de.id WHERE de.rider_id = ? AND LOWER(de.status) = 'pending' AND a.id IS NULL ORDER BY de.created_at ASC, de.id ASC`).bind(authResult.user.id).all();
        const selected = [];
        let total = 0;
        for (const row of (eligible.results || [])) {
          if (total + Number(row.amount_paise) <= amountPaise) {
            selected.push(row);
            total += Number(row.amount_paise);
          }
          if (total === amountPaise) break;
        }
        if (total !== amountPaise || selected.length === 0) {
          return response({ success: false, code: "INSUFFICIENT_OR_UNMATCHED_BALANCE", message: "Requested amount must match available, unallocated delivery earnings", available_paise: eligible.results?.reduce((s, x) => s + Number(x.amount_paise || 0), 0) || 0 }, 409);
        }
        const now = new Date().toISOString();
        const payoutId = crypto.randomUUID();
        const statements = [env.DB.prepare(`INSERT INTO rider_payout_requests (id, rider_id, amount_paise, upi_id_snapshot, status, rider_note, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`).bind(payoutId, authResult.user.id, amountPaise, upi, note || null, now, now)];
        for (const earning of selected) statements.push(env.DB.prepare(`INSERT INTO rider_payout_allocations (id, payout_request_id, earning_id, amount_paise, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), payoutId, earning.id, Number(earning.amount_paise), now));
        await env.DB.batch(statements);
        return response({ success: true, message: "Payout request submitted for Admin review", payout_id: payoutId, amount_paise: amountPaise, allocated_earnings: selected.length }, 201);
      } catch (error) {
        return response({ success: false, message: "Could not process payout request" }, 500);
      }
    }

    // PHASE 11: RIDER COD SETTLEMENT HISTORY / SUBMISSION
    if (url.pathname === "/api/rider/cod-settlements" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT id, amount_paise, payment_reference, rider_note, status, admin_note, verified_at, created_at, updated_at FROM rider_cod_settlements WHERE rider_id = ? ORDER BY created_at DESC LIMIT 100`).bind(authResult.user.id).all();
          return response({ success: true, settlements: result.results || [] });
        }
        const body = await request.json();
        const amountPaise = Number(body.amount_paise);
        const reference = String(body.payment_reference || "").trim();
        const note = String(body.rider_note || "").trim();
        if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 250000000 || !/^[A-Za-z0-9-]{8,32}$/.test(reference) || note.length > 500) {
          return response({ success: false, message: "Valid amount_paise, UTR/reference (8-32 characters), and note are required" }, 400);
        }
        const duplicate = await env.DB.prepare("SELECT id FROM rider_cod_settlements WHERE payment_reference = ? LIMIT 1").bind(reference).first();
        if (duplicate) return response({ success: false, message: "This payment reference has already been submitted" }, 409);
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        await env.DB.prepare(`INSERT INTO rider_cod_settlements (id, rider_id, amount_paise, payment_reference, rider_note, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`).bind(id, authResult.user.id, amountPaise, reference, note || null, now, now).run();
        return response({ success: true, message: "COD settlement submitted for verification", settlement_id: id }, 201);
      } catch (error) {
        return response({ success: false, message: "Could not process COD settlement" }, 500);
      }
    }

    // PHASE 11: RIDER SOS
    if (url.pathname === "/api/rider/sos" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT id, order_id, latitude, longitude, message, status, acknowledged_at, resolved_at, created_at FROM rider_sos_events WHERE rider_id = ? ORDER BY created_at DESC LIMIT 50`).bind(authResult.user.id).all();
          return response({ success: true, sos_events: result.results || [] });
        }
        const body = await request.json();
        const orderId = String(body.order_id || "").trim() || null;
        const latitude = body.latitude == null ? null : Number(body.latitude);
        const longitude = body.longitude == null ? null : Number(body.longitude);
        const message = String(body.message || "Emergency assistance requested").trim();
        if (message.length > 1000 || (latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) || (longitude !== null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)) || ((latitude === null) !== (longitude === null))) {
          return response({ success: false, message: "Invalid SOS message or GPS coordinates" }, 400);
        }
        if (orderId) {
          const owned = await env.DB.prepare("SELECT id FROM orders WHERE id = ? AND rider_id = ? LIMIT 1").bind(orderId, authResult.user.id).first();
          if (!owned) return response({ success: false, message: "Order is not assigned to this rider" }, 403);
        }
        const id = crypto.randomUUID();
        await env.DB.prepare(`INSERT INTO rider_sos_events (id, rider_id, order_id, latitude, longitude, message, status) VALUES (?, ?, ?, ?, ?, ?, 'open')`).bind(id, authResult.user.id, orderId, latitude, longitude, message || null).run();
        return response({ success: true, message: "SOS alert sent to Admin", sos_id: id }, 201);
      } catch (error) {
        return response({ success: false, message: "Could not submit SOS alert" }, 500);
      }
    }

    // PHASE 11: RIDER ONLINE/OFFLINE AUDIT
    if (url.pathname === "/api/rider/status" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;
      try {
        const body = await request.json();
        if (typeof body.online !== "boolean") return response({ success: false, message: "online must be true or false" }, 400);
        if (!body.online) {
          const active = await env.DB.prepare("SELECT id FROM orders WHERE rider_id = ? AND status IN ('picked_up') LIMIT 1").bind(authResult.user.id).first();
          if (active) return response({ success: false, code: "ACTIVE_DELIVERY", message: "Complete the active delivery before going offline" }, 409);
        }
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare("UPDATE rider_profiles SET online = ?, shift_started_at = ?, updated_at = ? WHERE rider_id = ?").bind(body.online ? 1 : 0, body.online ? Number(body.shiftStartedAt || Date.now()) : 0, now, authResult.user.id),
          env.DB.prepare("INSERT INTO rider_status_events (id, rider_id, old_status, new_status, reason, changed_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), authResult.user.id, body.online ? "offline" : "online", body.online ? "online" : "offline", "Rider app duty toggle", authResult.user.id, now)
        ]);
        return response({ success: true, online: body.online, message: body.online ? "You are online" : "You are offline" });
      } catch (error) {
        return response({ success: false, message: "Could not update rider status" }, 500);
      }
    }

    // PHASE 11: CUSTOMER RATES A COMPLETED RIDER DELIVERY
    if (url.pathname === "/api/orders/rider-rating" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      try {
        const body = await request.json();
        const orderId = String(body.order_id || "").trim();
        const rating = Number(body.rating);
        const comment = String(body.comment || "").trim();
        if (!orderId || !Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length > 1000) return response({ success: false, message: "Order ID, rating from 1 to 5, and comment up to 1000 characters are required" }, 400);
        const order = await env.DB.prepare("SELECT id, rider_id, status FROM orders WHERE id = ? AND customer_id = ? LIMIT 1").bind(orderId, authResult.user.id).first();
        if (!order || !order.rider_id) return response({ success: false, message: "Order or assigned rider not found" }, 404);
        if (String(order.status).toLowerCase() !== "delivered") return response({ success: false, message: "Only delivered orders can be rated" }, 409);
        const id = crypto.randomUUID();
        await env.DB.prepare("INSERT INTO rider_ratings (id, order_id, rider_id, customer_id, rating, comment) VALUES (?, ?, ?, ?, ?, ?)").bind(id, orderId, order.rider_id, authResult.user.id, rating, comment || null).run();
        await env.DB.prepare(`UPDATE rider_profiles SET rating_avg = (SELECT AVG(rating) FROM rider_ratings WHERE rider_id = ?), rating_count = (SELECT COUNT(*) FROM rider_ratings WHERE rider_id = ?), updated_at = ? WHERE rider_id = ?`).bind(order.rider_id, order.rider_id, new Date().toISOString(), order.rider_id).run();
        return response({ success: true, message: "Rider rating submitted", rating_id: id }, 201);
      } catch (error) {
        if (String(error?.message || "").toLowerCase().includes("unique")) return response({ success: false, message: "This order has already been rated" }, 409);
        return response({ success: false, message: "Could not submit rider rating" }, 500);
      }
    }

    // PHASE 11: ADMIN PAYOUT QUEUE AND REVIEW
    if (url.pathname === "/api/admin/rider-payout-requests" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT p.*, u.name AS rider_name, u.phone AS rider_phone, u.email AS rider_email FROM rider_payout_requests p JOIN users u ON u.id = p.rider_id ORDER BY CASE p.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, p.created_at DESC LIMIT 200`).all();
          return response({ success: true, payouts: result.results || [] });
        }
        const body = await request.json();
        const payoutId = String(body.payout_id || "").trim();
        const action = String(body.action || "").toLowerCase();
        const adminNote = String(body.admin_note || "").trim();
        const paymentReference = String(body.payment_reference || "").trim();
        if (!payoutId || !["approve", "pay", "reject"].includes(action) || adminNote.length > 1000 || paymentReference.length > 100) return response({ success: false, message: "Invalid payout review request" }, 400);
        const payout = await env.DB.prepare("SELECT id, status FROM rider_payout_requests WHERE id = ? LIMIT 1").bind(payoutId).first();
        if (!payout) return response({ success: false, message: "Payout request not found" }, 404);
        const now = new Date().toISOString();
        if (action === "approve") {
          if (payout.status !== "pending") return response({ success: false, message: "Only pending payouts can be approved" }, 409);
          await env.DB.prepare("UPDATE rider_payout_requests SET status = 'approved', admin_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'").bind(adminNote || null, authResult.user.id, now, now, payoutId).run();
        } else if (action === "pay") {
          if (!["pending", "approved"].includes(payout.status) || !paymentReference) return response({ success: false, message: "A pending/approved payout and payment reference are required" }, 409);
          const allocations = await env.DB.prepare("SELECT earning_id FROM rider_payout_allocations WHERE payout_request_id = ?").bind(payoutId).all();
          if (!allocations.results?.length) return response({ success: false, message: "Payout has no earning allocations" }, 409);
          const statements = [env.DB.prepare("UPDATE rider_payout_requests SET status = 'paid', admin_note = ?, reviewed_by = ?, reviewed_at = ?, paid_at = ?, payment_reference = ?, updated_at = ? WHERE id = ? AND status IN ('pending','approved')").bind(adminNote || null, authResult.user.id, now, now, paymentReference, now, payoutId)];
          for (const row of allocations.results) statements.push(env.DB.prepare("UPDATE delivery_earnings SET status = 'paid' WHERE id = ? AND status = 'pending'").bind(row.earning_id));
          await env.DB.batch(statements);
        } else {
          if (!["pending", "approved"].includes(payout.status)) return response({ success: false, message: "Only pending or approved payouts can be rejected" }, 409);
          await env.DB.batch([
            env.DB.prepare("UPDATE rider_payout_requests SET status = 'rejected', admin_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status IN ('pending','approved')").bind(adminNote || null, authResult.user.id, now, now, payoutId),
            env.DB.prepare("DELETE FROM rider_payout_allocations WHERE payout_request_id = ?").bind(payoutId)
          ]);
        }
        return response({ success: true, message: `Payout ${action} action completed` });
      } catch (error) {
        return response({ success: false, message: "Could not review payout request" }, 500);
      }
    }

    // PHASE 11: ADMIN COD SETTLEMENT QUEUE / REVIEW
    if (url.pathname === "/api/admin/rider-cod-settlements" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT c.*, u.name AS rider_name, u.phone AS rider_phone FROM rider_cod_settlements c JOIN users u ON u.id = c.rider_id ORDER BY CASE c.status WHEN 'pending' THEN 0 ELSE 1 END, c.created_at DESC LIMIT 200`).all();
          return response({ success: true, settlements: result.results || [] });
        }
        const body = await request.json();
        const id = String(body.settlement_id || "").trim();
        const action = String(body.action || "").toLowerCase();
        const note = String(body.admin_note || "").trim();
        if (!id || !["verify", "reject"].includes(action) || note.length > 1000) return response({ success: false, message: "Invalid settlement review request" }, 400);
        const now = new Date().toISOString();
        const result = await env.DB.prepare("UPDATE rider_cod_settlements SET status = ?, admin_note = ?, verified_by = ?, verified_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'").bind(action === "verify" ? "verified" : "rejected", note || null, authResult.user.id, now, now, id).run();
        if (result.meta.changes !== 1) return response({ success: false, message: "Pending settlement not found or already reviewed" }, 409);
        return response({ success: true, message: action === "verify" ? "COD settlement verified" : "COD settlement rejected" });
      } catch (error) {
        return response({ success: false, message: "Could not review COD settlement" }, 500);
      }
    }

    // PHASE 11: ADMIN SOS QUEUE / REVIEW
    if (url.pathname === "/api/admin/rider-sos" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT s.*, u.name AS rider_name, u.phone AS rider_phone FROM rider_sos_events s JOIN users u ON u.id = s.rider_id ORDER BY CASE s.status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END, s.created_at DESC LIMIT 200`).all();
          return response({ success: true, sos_events: result.results || [] });
        }
        const body = await request.json();
        const id = String(body.sos_id || "").trim();
        const action = String(body.action || "").toLowerCase();
        if (!id || !["acknowledge", "resolve", "false_alarm"].includes(action)) return response({ success: false, message: "Invalid SOS review request" }, 400);
        const now = new Date().toISOString();
        const status = action === "acknowledge" ? "acknowledged" : action === "resolve" ? "resolved" : "false_alarm";
        const update = await env.DB.prepare(`UPDATE rider_sos_events SET status = ?, acknowledged_by = CASE WHEN ? = 'acknowledged' THEN ? ELSE acknowledged_by END, acknowledged_at = CASE WHEN ? = 'acknowledged' THEN ? ELSE acknowledged_at END, resolved_at = CASE WHEN ? IN ('resolved','false_alarm') THEN ? ELSE resolved_at END WHERE id = ? AND status IN ('open','acknowledged')`).bind(status, status, authResult.user.id, status, now, status, now, id).run();
        if (update.meta.changes !== 1) return response({ success: false, message: "SOS event not found or already closed" }, 409);
        return response({ success: true, message: `SOS marked ${status}` });
      } catch (error) {
        return response({ success: false, message: "Could not review SOS event" }, 500);
      }
    }

    // PHASE 11: RIDER RATINGS HISTORY
    if (url.pathname === "/api/rider/ratings" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      try {
        const result = await env.DB.prepare(`SELECT r.id, r.order_id, r.rating, r.comment, r.created_at, u.name AS customer_name FROM rider_ratings r LEFT JOIN users u ON u.id = r.customer_id WHERE r.rider_id = ? ORDER BY r.created_at DESC LIMIT 100`).bind(authResult.user.id).all();
        return response({ success: true, ratings: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch rider ratings" }, 500);
      }
    }

    // ADMIN: DASHBOARD SUMMARY (read-only)
    if (url.pathname === "/api/admin/dashboard" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const [users, customers, riders, stores, products, orders, pendingEarnings] =
          await Promise.all([
            env.DB.prepare("SELECT COUNT(*) AS total FROM users").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM users WHERE role = 'customer'").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM users WHERE role = 'rider'").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM stores").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM products WHERE active = 1").first(),
            env.DB.prepare(`
              SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
                SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN total_paise ELSE 0 END), 0) AS paid_revenue_paise
              FROM orders
            `).first(),
            env.DB.prepare(`
              SELECT COALESCE(SUM(amount_paise), 0) AS total
              FROM delivery_earnings WHERE status = 'pending'
            `).first()
          ]);

        return response({
          success: true,
          stats: {
            totalUsers: users?.total || 0,
            totalCustomers: customers?.total || 0,
            totalRiders: riders?.total || 0,
            totalStores: stores?.total || 0,
            activeProducts: products?.total || 0,
            totalOrders: orders?.total || 0,
            pendingOrders: orders?.pending || 0,
            deliveredOrders: orders?.delivered || 0,
            cancelledOrders: orders?.cancelled || 0,
            paidRevenuePaise: orders?.paid_revenue_paise || 0,
            pendingRiderEarningsPaise: pendingEarnings?.total || 0
          }
        });
      } catch (error) {
        return response({ success: false, message: "Could not load dashboard summary" }, 500);
      }
    }

    // ADMIN: UPDATE ORDER STATUS (admin-only)
    if (url.pathname === "/api/admin/orders/status" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const body = await request.json();
        const orderId = String(body.orderId || "").trim();
        const requestedStatus = String(body.status || "").trim().toUpperCase();
        const allowedStatuses = {
          PREPARING: "preparing",
          READY_FOR_PICKUP: "ready_for_pickup",
          OUT_FOR_DELIVERY: "out_for_delivery"
        };
        const dbStatus = allowedStatuses[requestedStatus];
        if (!orderId || !dbStatus) {
          return response({ success: false, message: "Invalid order ID or status" }, 400);
        }

        const existing = await env.DB.prepare(
          "SELECT id, status, pickup_code_hash FROM orders WHERE id = ?"
        ).bind(orderId).first();
        if (!existing) {
          return response({ success: false, message: "Order not found" }, 404);
        }
        const currentStatus = String(existing.status || "").toLowerCase();
        if (["delivered", "cancelled", "picked_up"].includes(currentStatus)) {
          return response({ success: false, message: "This order status cannot be changed from the Admin quick-status action" }, 409);
        }

        const now = new Date().toISOString();
        let pickupCode = null;
        let pickupCodeHash = existing.pickup_code_hash || null;

        // Every explicit Admin READY_FOR_PICKUP action rotates the code.
        // Only the SHA-256 hash is stored; plaintext is returned once to Admin.
        if (dbStatus === "ready_for_pickup") {
          pickupCode = String(
            crypto.getRandomValues(new Uint32Array(1))[0] % 1000000
          ).padStart(6, "0");
          const hashBuffer = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(pickupCode)
          );
          pickupCodeHash = Array.from(new Uint8Array(hashBuffer))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
        }

        await env.DB.prepare(
          "UPDATE orders SET status = ?, pickup_code_hash = ?, updated_at = ? WHERE id = ?"
        ).bind(dbStatus, pickupCodeHash, now, orderId).run();

        await env.DB.prepare(`
          INSERT INTO order_events
          (id, order_id, actor_id, old_status, new_status, note, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).bind(
          crypto.randomUUID(),
          orderId,
          authResult.user.id,
          currentStatus,
          dbStatus,
          dbStatus === "ready_for_pickup"
            ? "Admin marked order ready for pickup; pickup code generated or rotated"
            : "Admin updated order status",
          now
        ).run();

        return response({
          success: true,
          order: { id: orderId, status: dbStatus },
          ...(pickupCode ? { pickup_code: pickupCode } : {}),
          message: pickupCode
            ? "Order ready for pickup; new pickup code generated"
            : "Order status updated"
        });
      } catch (error) {
        return response({ success: false, message: "Could not update order status" }, 500);
      }
    }

    // ADMIN: LIST ORDERS (read-only)
    if (url.pathname === "/api/admin/orders" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
        const result = await env.DB.prepare(`
          SELECT o.id, o.customer_id, cu.name AS customer_name,
            cu.phone AS customer_phone, o.store_id, s.name AS store_name,
            o.rider_id, ru.name AS rider_name, o.status,
            o.subtotal_paise, o.delivery_fee_paise, o.total_paise,
            o.payment_status, o.payment_method, o.created_at, o.updated_at,
            o.delivery_latitude, o.delivery_longitude
          FROM orders o
          LEFT JOIN users cu ON cu.id = o.customer_id
          LEFT JOIN stores s ON s.id = o.store_id
          LEFT JOIN users ru ON ru.id = o.rider_id
          ORDER BY o.created_at DESC
          LIMIT ?
        `).bind(limit).all();

        const orders = [];
        for (const order of (result.results || [])) {
          const itemResult = await env.DB.prepare(`
            SELECT product_id, product_name, quantity, unit_price_paise
            FROM order_items
            WHERE order_id = ?
          `).bind(order.id).all();

          orders.push({
            ...order,
            items: itemResult.results || []
          });
        }

        return response({ success: true, count: orders.length, orders });
      } catch (error) {
        return response({ success: false, message: "Could not fetch admin orders" }, 500);
      }
    }

    // ADMIN: LIST STORES (read-only)
    if (url.pathname === "/api/admin/stores" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT s.id, s.owner_id, u.name AS owner_name, u.email AS owner_email,
            u.phone AS owner_phone, s.name, s.address, s.latitude, s.longitude,
            s.status, s.created_at
          FROM stores s
          LEFT JOIN users u ON u.id = s.owner_id
          ORDER BY s.created_at DESC
          LIMIT 200
        `).all();
        return response({ success: true, count: (result.results || []).length, stores: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch stores" }, 500);
      }
    }

    // ADMIN: LIST PRODUCTS (read-only)
    if (url.pathname === "/api/admin/products" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT p.id, p.store_id, s.name AS store_name, p.name,
            p.description, p.price_paise, p.stock, p.image_key,
            p.active, p.created_at
          FROM products p
          LEFT JOIN stores s ON s.id = p.store_id
          ORDER BY p.created_at DESC
          LIMIT 300
        `).all();
        return response({ success: true, count: (result.results || []).length, products: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch products" }, 500);
      }
    }

    // ADMIN: ASSIGN RIDER TO ORDER (D1)
    if (url.pathname === "/api/admin/orders/assign-rider" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const body = await request.json();
        const orderId = String(body.orderId || "").trim();
        const riderId = String(body.riderId || "").trim();
        if (!orderId || !riderId) {
          return response({ success: false, message: "orderId and riderId are required" }, 400);
        }

        const order = await env.DB.prepare(
          "SELECT id, status, rider_id FROM orders WHERE id = ?"
        ).bind(orderId).first();
        if (!order) return response({ success: false, message: "Order not found" }, 404);
        const orderStatus = String(order.status || "").toLowerCase();
        if (["delivered", "cancelled"].includes(orderStatus)) {
          return response({ success: false, message: "Delivered or cancelled orders cannot be assigned" }, 409);
        }

        const rider = await env.DB.prepare(
          "SELECT id, name, role, status FROM users WHERE id = ?"
        ).bind(riderId).first();
        if (!rider || rider.role !== "rider") {
          return response({ success: false, message: "Selected rider was not found" }, 404);
        }
        if (String(rider.status || "").toLowerCase() !== "active") {
          return response({ success: false, message: "Selected rider is not active" }, 409);
        }

        const now = new Date().toISOString();
        await env.DB.prepare(
          "UPDATE orders SET rider_id = ?, updated_at = ? WHERE id = ?"
        ).bind(riderId, now, orderId).run();

        await env.DB.prepare(`
          INSERT INTO order_events
          (id, order_id, actor_id, old_status, new_status, note, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).bind(
          crypto.randomUUID(), orderId, authResult.user.id,
          orderStatus || null, orderStatus || null,
          "Rider assigned: " + riderId, now
        ).run();

        return response({
          success: true,
          message: "Rider assigned successfully",
          order: { id: orderId, rider_id: riderId },
          rider: { id: rider.id, name: rider.name }
        });
      } catch (error) {
        return response({ success: false, message: "Could not assign rider" }, 500);
      }
    }

    // ADMIN: LIST RIDERS (read-only)
    if (url.pathname === "/api/admin/riders" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT u.id, u.name, u.email, u.phone, u.role, u.status,
            u.current_latitude, u.current_longitude, u.created_at,
            rp.vehicle_type, rp.vehicle_number, rp.upi_id,
            rp.approved, rp.online, rp.suspended, rp.admin_note,
            rp.rating_avg, rp.rating_count, rp.kyc_status,
            rp.kyc_document_key, rp.created_at AS profile_created_at,
            rp.updated_at AS profile_updated_at
          FROM users u
          LEFT JOIN rider_profiles rp ON rp.rider_id = u.id
          WHERE u.role = 'rider'
          ORDER BY u.created_at DESC LIMIT 200
        `).all();
        return response({ success: true, count: (result.results || []).length, riders: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch riders" }, 500);
      }
    }

    // ADMIN: LIST CUSTOMERS (read-only)
    if (url.pathname === "/api/admin/customers" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT id, name, email, phone, role, status, created_at
          FROM users
          WHERE role = 'customer'
          ORDER BY created_at DESC
          LIMIT 300
        `).all();
        return response({ success: true, count: (result.results || []).length, customers: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch customers" }, 500);
      }
    }


    // COMPAT: original Kotlin Rider app read-only sync mapped to shared Chutki D1.
    if (url.pathname === "/api/rider/sync" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      try {
        const uid = authResult.user.id;
        const [profile, orderRows, storeRows, settingRows, payoutRows, settlementRows, ratingRows, sosRows, kycRow, agreementRow, feedbackRows] = await Promise.all([
          env.DB.prepare("SELECT u.id,u.name,u.email,u.phone,u.current_latitude,u.current_longitude,rp.vehicle_type,rp.vehicle_number,rp.upi_id,rp.approved,rp.online,rp.suspended,rp.admin_note,rp.rating_avg,rp.rating_count,rp.kyc_status,rp.shift_started_at,rp.last_seen,rp.gps_accuracy FROM users u LEFT JOIN rider_profiles rp ON rp.rider_id=u.id WHERE u.id=? AND u.role='rider'").bind(uid).first(),
          env.DB.prepare("SELECT o.id,o.customer_id,cu.name AS customer_name,cu.phone AS customer_phone,o.store_id,s.name AS store_name,s.address AS store_address,s.latitude AS store_latitude,s.longitude AS store_longitude,o.rider_id,o.status,o.subtotal_paise,o.delivery_fee_paise,o.total_paise,o.payment_status,o.payment_method,o.created_at,o.updated_at,o.delivery_latitude,o.delivery_longitude,o.rider_accepted_at,o.pickup_verified_at,o.cancellation_locked,o.delivery_otp_hash,o.delivery_otp_expires_at,o.delivery_proof_photo,o.rider_latitude,o.rider_longitude,o.distance_km,o.rider_earning_paise FROM orders o LEFT JOIN users cu ON cu.id=o.customer_id LEFT JOIN stores s ON s.id=o.store_id WHERE o.rider_id=? AND LOWER(o.status) NOT IN ('cancelled') ORDER BY o.created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,name,address,latitude,longitude,status FROM stores WHERE status='active' ORDER BY name LIMIT 300").all(),
          env.DB.prepare("SELECT key,value FROM app_settings").all(),
          env.DB.prepare("SELECT id,amount_paise,upi_id_snapshot,status,created_at,paid_at FROM rider_payout_requests WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,amount_paise,payment_reference,status,created_at FROM rider_cod_settlements WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,order_id,rating,comment,created_at FROM rider_ratings WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,order_id,message,status,created_at FROM rider_sos_events WHERE rider_id=? ORDER BY created_at DESC LIMIT 50").bind(uid).all(),
          env.DB.prepare("SELECT license_number,vehicle_reg_number,id_last4,emergency_contact_name,emergency_contact_phone,status,admin_note,id_document_photo,selfie_photo,submitted_at FROM rider_kyc_submissions WHERE rider_id=?").bind(uid).first(),
          env.DB.prepare("SELECT agreement_version,agreement_hash,accepted_at FROM rider_agreement_acceptances WHERE rider_id=? ORDER BY accepted_at DESC LIMIT 1").bind(uid).first(),
          env.DB.prepare("SELECT id,name,phone,subject,message,status,admin_reply,created_at FROM rider_feedback WHERE rider_id=? ORDER BY created_at DESC LIMIT 50").bind(uid).all()
        ]);
        if(!profile) return response({success:false,message:"Rider profile not found"},404);
        const settings={};
        for(const row of settingRows.results||[]){try{settings[row.key]=JSON.parse(row.value)}catch{settings[row.key]=Number.isFinite(Number(row.value))?Number(row.value):row.value}}
        settings.riderBaseFee=Number(settings.rider_earning_minimum_paise||2000)/100;
        settings.riderPerKmRate=Number(settings.rider_earning_extra_per_km_paise||600)/100;
        settings.riderBaseDistanceKm=Number(settings.rider_earning_included_km||2);
        settings.distanceEarningsEnabled=true;
        const stores=(storeRows.results||[]).map(s=>({id:s.id,name:s.name,address:s.address||"",lat:s.latitude,lng:s.longitude}));
        const orders=[];
        for(const o of orderRows.results||[]){
          const items=await env.DB.prepare("SELECT product_name AS name,quantity AS qty FROM order_items WHERE order_id=?").bind(o.id).all();
          const sm={placed:"PENDING",confirmed:"ACCEPTED",preparing:"PREPARING",ready_for_pickup:"READY_FOR_PICKUP",picked_up:"PICKED_UP",out_for_delivery:"OUT_FOR_DELIVERY",delivered:"DELIVERED",cancelled:"CANCELLED"};
          orders.push({orderId:o.id,customerUid:o.customer_id,restaurantId:o.store_id,phone:o.customer_phone||"",address:"",customerLat:o.delivery_latitude,customerLng:o.delivery_longitude,paymentMode:String(o.payment_method||"COD").toUpperCase(),paymentStatus:String(o.payment_status||"PENDING").toUpperCase(),status:sm[String(o.status||"").toLowerCase()]||String(o.status||"PENDING").toUpperCase(),readyForPickup:String(o.status||"").toLowerCase()==="ready_for_pickup",totalAmount:Number(o.total_paise||0)/100,deliveryCharge:Number(o.delivery_fee_paise||0)/100,deliveryUid:o.rider_id,assignedRiderId:o.rider_id,riderAccepted:!!o.rider_accepted_at,riderAcceptedAt:Date.parse(o.rider_accepted_at||"")||0,readyForPickupAt:String(o.status||"").toLowerCase()==="ready_for_pickup"?(Date.parse(o.updated_at||"")||0):0,pickupVerified:["picked_up","out_for_delivery","delivered"].includes(String(o.status||"").toLowerCase()),cancellationLocked:Number(o.cancellation_locked||0)===1||["picked_up","out_for_delivery","delivered"].includes(String(o.status||"").toLowerCase()),deliveryOtpHash:o.delivery_otp_hash||"",deliveryOtpExpiresAt:Date.parse(o.delivery_otp_expires_at||"")||0,deliveryProofPhoto:o.delivery_proof_photo||"",riderLat:o.rider_latitude,riderLng:o.rider_longitude,distanceKm:o.distance_km,riderEarning:Number(o.rider_earning_paise||0)/100,createdAt:Date.parse(o.created_at||"")||0,updatedAt:Date.parse(o.updated_at||"")||0,items:items.results||[]});
        }
        const payouts=(payoutRows.results||[]).map(p=>({id:p.id,riderUid:uid,riderName:profile.name,riderPhone:profile.phone||"",riderUpiId:p.upi_id_snapshot||profile.upi_id||"",amount:Number(p.amount_paise||0)/100,status:String(p.status||"pending").toUpperCase(),createdAt:Date.parse(p.created_at||"")||0}));
        const settlements=(settlementRows.results||[]).map(s=>({id:s.id,riderUid:uid,riderName:profile.name,amount:Number(s.amount_paise||0)/100,mode:"UPI",utr:s.payment_reference||"",status:String(s.status||"pending").toUpperCase(),createdAt:Date.parse(s.created_at||"")||0}));
        const ratings=(ratingRows.results||[]).map(x=>({id:x.id,customerName:"Customer",rating:x.rating,comment:x.comment||"",createdAt:Date.parse(x.created_at||"")||0}));
        const emergencies=(sosRows.results||[]).map(x=>({id:x.id,orderId:x.order_id||"",riderId:uid,reason:"SOS",description:x.message||"",status:String(x.status||"pending").toUpperCase(),createdAt:Date.parse(x.created_at||"")||0}));
        return response({success:true,rider:{uid:profile.id,name:profile.name,email:profile.email,phone:profile.phone||"",upiId:profile.upi_id||"",vehicle:profile.vehicle_type||profile.vehicle_number||"",approved:Number(profile.approved)===1,online:Number(profile.online)===1,accuracy:profile.gps_accuracy,lastSeen:Date.parse(profile.last_seen||"")||0,shiftStartedAt:Number(profile.shift_started_at||0),suspended:Number(profile.suspended)===1,adminNote:profile.admin_note||"",ratingAvg:Number(profile.rating_avg||5),ratingCount:Number(profile.rating_count||0),lat:profile.current_latitude,lng:profile.current_longitude,kyc:{licenseNumber:kycRow?.license_number||"",vehicleRegNumber:kycRow?.vehicle_reg_number||"",idLast4:kycRow?.id_last4||"",emergencyContactName:kycRow?.emergency_contact_name||"",emergencyContactPhone:kycRow?.emergency_contact_phone||"",kycStatus:String(kycRow?.status||profile.kyc_status||"NOT_SUBMITTED").toUpperCase(),kycNote:kycRow?.admin_note||"",idDocumentPhoto:kycRow?.id_document_photo||"",selfiePhoto:kycRow?.selfie_photo||"",submittedAt:Date.parse(kycRow?.submitted_at||"")||0},agreementAccepted:!!agreementRow,privacyPolicyAccepted:!!agreementRow,agreementAcceptedVersion:agreementRow?.agreement_version||"",agreementAcceptedHash:agreementRow?.agreement_hash||"",agreementAcceptedAt:Date.parse(agreementRow?.accepted_at||"")||0},stores,adminSettings:settings,settings,orders,ratings,feedbacks:(feedbackRows.results||[]).map(f=>({id:f.id,uid:uid,role:"RIDER",name:f.name||profile.name,phone:f.phone||profile.phone||"",subject:f.subject||"",message:f.message,status:f.status,adminReply:f.admin_reply||"",createdAt:Date.parse(f.created_at||"")||0})),emergencies,settlements,payouts});
      } catch(error) { return response({success:false,message:"Could not sync rider data"},500); }
    }


    // RIDER KYC: persist submitted details for Admin review; never approve automatically.
    if(url.pathname==="/api/rider/kyc" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const license=String(b.licenseNumber||"").trim().slice(0,40), reg=String(b.vehicleRegNumber||"").trim().slice(0,40);
      const last4=String(b.idLast4||"").replace(/\D/g,"").slice(-4), contact=String(b.emergencyContactName||"").trim().slice(0,100), phone=String(b.emergencyContactPhone||"").replace(/\D/g,"").slice(-10);
      const idPhoto=String(b.idDocumentPhoto||""), selfie=String(b.selfiePhoto||"");
      if(!license||!reg||last4.length!==4||!contact||phone.length!==10||idPhoto.length>1100000||selfie.length>1100000) return response({success:false,message:"Valid KYC details and photos (max 1.1MB each) are required"},400);
      const now=new Date(Number(b.submittedAt)||Date.now()).toISOString();
      await env.DB.prepare("INSERT INTO rider_kyc_submissions (id,rider_id,license_number,vehicle_reg_number,id_last4,emergency_contact_name,emergency_contact_phone,id_document_photo,selfie_photo,status,submitted_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT(rider_id) DO UPDATE SET license_number=excluded.license_number,vehicle_reg_number=excluded.vehicle_reg_number,id_last4=excluded.id_last4,emergency_contact_name=excluded.emergency_contact_name,emergency_contact_phone=excluded.emergency_contact_phone,id_document_photo=excluded.id_document_photo,selfie_photo=excluded.selfie_photo,status='pending',submitted_at=excluded.submitted_at,updated_at=excluded.updated_at").bind(crypto.randomUUID(),a.user.id,license,reg,last4,contact,phone,idPhoto,selfie,now,new Date().toISOString()).run();
      await env.DB.prepare("UPDATE rider_profiles SET kyc_status='pending',updated_at=? WHERE rider_id=?").bind(new Date().toISOString(),a.user.id).run();
      return response({success:true,message:"KYC submitted for Admin review",kycStatus:"PENDING"},201);
    }
    if(url.pathname==="/api/rider/agreements/accept" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const version=String(b.agreementVersion||"").trim(),hash=String(b.agreementHash||"").trim();
      if(!version||version.length>40||hash.length>128)return response({success:false,message:"Agreement version and hash required"},400);
      const at=new Date(Number(b.acceptedAt)||Date.now()).toISOString();
      await env.DB.prepare("INSERT INTO rider_agreement_acceptances (id,rider_id,agreement_version,agreement_hash,agreement_title,privacy_title,accepted_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),a.user.id,version,hash,String(b.agreementTitle||"").slice(0,160),String(b.privacyPolicyTitle||"").slice(0,160),at).run();
      return response({success:true,message:"Agreement acceptance recorded"});
    }
    if(url.pathname==="/api/emergencies" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const ids=Array.isArray(b.orderIds)?b.orderIds.map(String).slice(0,10):[];
      const desc=String(b.description||b.reason||"Emergency assistance requested").trim().slice(0,1000);
      const lat=b.lat==null?null:Number(b.lat),lng=b.lng==null?null:Number(b.lng);
      if((lat!==null&&(!Number.isFinite(lat)||lat < -90||lat>90))||(lng!==null&&(!Number.isFinite(lng)||lng < -180||lng>180)))return response({success:false,message:"Invalid GPS coordinates"},400);
      for(const orderId of ids){const own=await env.DB.prepare("SELECT id FROM orders WHERE id=? AND rider_id=?").bind(orderId,a.user.id).first();if(!own)return response({success:false,message:"An order is not assigned to this rider"},403);}
      const idsToInsert=ids.length?ids:[null];
      const batch=idsToInsert.map(orderId=>env.DB.prepare("INSERT INTO rider_sos_events (id,rider_id,order_id,latitude,longitude,message,status) VALUES (?,?,?,?,?,?,'open')").bind(crypto.randomUUID(),a.user.id,orderId,lat,lng,desc));
      await env.DB.batch(batch);
      return response({success:true,message:"Emergency alert sent to Admin",count:batch.length},201);
    }
    if(url.pathname==="/api/feedbacks" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const subject=String(b.subject||"Support request").trim().slice(0,160),message=String(b.message||"").trim().slice(0,3000);
      if(!message)return response({success:false,message:"Feedback message required"},400);
      await env.DB.prepare("INSERT INTO rider_feedback (id,rider_id,name,phone,subject,message) VALUES (?,?,?,?,?,?)").bind(crypto.randomUUID(),a.user.id,a.user.name,a.user.phone,subject,message).run();
      return response({success:true,message:"Feedback submitted"},201);
    }
    if(url.pathname==="/api/security-logs" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      await env.DB.prepare("INSERT INTO rider_security_logs (id,rider_id,order_id,event_type,attempted_action,result) VALUES (?,?,?,?,?,?)").bind(crypto.randomUUID(),a.user.id,String(b.orderId||"").slice(0,100),String(b.eventType||"unknown").slice(0,100),String(b.attemptedAction||"").slice(0,500),String(b.result||"BLOCKED").slice(0,40)).run();
      return response({success:true},201);
    }


    // RIDER: ACCEPT ASSIGNED ORDERS. Assignment is created by Admin; rider cannot claim another rider's order.
    if(url.pathname==="/api/rider/accept-orders" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})), ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String).filter(x=>x.length&&x.length<100))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const now=new Date().toISOString();
      const accepted=[];
      for(const id of ids){
        const o=await env.DB.prepare("SELECT id,rider_id,status FROM orders WHERE id=?").bind(id).first();
        if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider: "+id},403);
        if(!["confirmed","preparing","ready_for_pickup"].includes(o.status))return response({success:false,message:"Order cannot be accepted in current status"},409);
        await env.DB.prepare("UPDATE orders SET rider_accepted_at=?,updated_at=? WHERE id=? AND rider_id=?").bind(now,now,id,a.user.id).run();
        accepted.push(id);
      }
      return response({success:true,acceptedOrderIds:accepted,acceptedAt:now});
    }
    // RIDER: PASS A PRE-PICKUP TRIP TO THE NEXT AVAILABLE APPROVED RIDER.
    if(url.pathname==="/api/rider/pass-orders" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})), ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const rows=[];
      for(const id of ids){const o=await env.DB.prepare("SELECT id,rider_id,status FROM orders WHERE id=?").bind(id).first();if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider"},403);if(["picked_up","out_for_delivery","delivered"].includes(o.status))return response({success:false,message:"Picked-up or completed orders cannot be passed"},409);rows.push(o);}
      const lat=Number(b.fallbackLat),lng=Number(b.fallbackLng);
      const candidates=await env.DB.prepare("SELECT u.id,u.current_latitude,u.current_longitude FROM users u JOIN rider_profiles rp ON rp.rider_id=u.id WHERE u.role='rider' AND u.status='active' AND rp.approved=1 AND rp.suspended=0 AND rp.online=1 AND u.id<>? AND u.current_latitude IS NOT NULL AND u.current_longitude IS NOT NULL").bind(a.user.id).all();
      const distance=(x,y)=>{const rad=v=>v*Math.PI/180,dl=rad(x.lat-lat),dn=rad(x.lng-lng),h=Math.sin(dl/2)**2+Math.cos(rad(lat))*Math.cos(rad(x.lat))*Math.sin(dn/2)**2;return 6371*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));};
      let next=null;
      if(Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=90&&Math.abs(lng)<=180){
        const scored=(candidates.results||[]).map(c=>({id:c.id,lat:Number(c.current_latitude),lng:Number(c.current_longitude)})).filter(c=>Number.isFinite(c.lat)&&Number.isFinite(c.lng)).map(c=>({id:c.id,d:distance(c)})).sort((x,y)=>x.d-y.d);
        next=scored[0]||null;
      }
      if(!next)return response({success:true,reassigned:false,message:"No other approved online rider is currently available"});
      const now=new Date().toISOString();
      for(const o of rows){await env.DB.prepare("UPDATE orders SET rider_id=?,rider_accepted_at=NULL,updated_at=? WHERE id=? AND rider_id=?").bind(next.id,now,o.id,a.user.id).run();await env.DB.prepare("INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),o.id,a.user.id,o.status,o.status,"Rider passed trip: "+String(b.reason||"").slice(0,200),now).run();}
      return response({success:true,reassigned:true,reassignedTo:next.id});
    }
    // RIDER: START THE DELIVERY LEG AFTER VERIFIED PICKUP.
    if(url.pathname==="/api/rider/start-transit" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})),ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const now=new Date().toISOString();
      for(const id of ids){
        const o=await env.DB.prepare("SELECT id,status,rider_id FROM orders WHERE id=?").bind(id).first();
        if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider"},403);
        if(o.status!=="picked_up"&&o.status!=="out_for_delivery")return response({success:false,message:"Pickup must be verified before starting transit"},409);
        if(o.status==="picked_up"){await env.DB.prepare("UPDATE orders SET status='out_for_delivery',updated_at=? WHERE id=? AND rider_id=? AND status='picked_up'").bind(now,id,a.user.id).run();await env.DB.prepare("INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,a.user.id,"picked_up","out_for_delivery","Rider started delivery transit",now).run();}
      }
      return response({success:true,status:"out_for_delivery"});
    }


    // RIDER: COMPLETE MULTIPLE ASSIGNED DELIVERIES. Earnings are calculated server-side.
    if(url.pathname==="/api/rider/complete-orders" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})),ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const settingsRows=await env.DB.prepare("SELECT key,value FROM app_settings WHERE key IN ('rider_earning_minimum_paise','rider_earning_included_km','rider_earning_extra_per_km_paise')").all();
      const cfg={};for(const x of settingsRows.results||[])cfg[x.key]=Number(x.value);
      const min=Number.isFinite(cfg.rider_earning_minimum_paise)?cfg.rider_earning_minimum_paise:2000;
      const included=Number.isFinite(cfg.rider_earning_included_km)?cfg.rider_earning_included_km:2;
      const extra=Number.isFinite(cfg.rider_earning_extra_per_km_paise)?cfg.rider_earning_extra_per_km_paise:600;
      const rad=v=>v*Math.PI/180, distance=(la1,lo1,la2,lo2)=>{const d1=rad(la2-la1),d2=rad(lo2-lo1),h=Math.sin(d1/2)**2+Math.cos(rad(la1))*Math.cos(rad(la2))*Math.sin(d2/2)**2;return 6371*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));};
      const now=new Date(Number(b.delivered_at)||Date.now()).toISOString(),proof=String(b.delivery_proof_photo||"").slice(0,1000000),completed=[];
      for(const id of ids){
        const o=await env.DB.prepare("SELECT o.id,o.rider_id,o.status,o.delivery_latitude,o.delivery_longitude,s.latitude AS store_lat,s.longitude AS store_lng FROM orders o JOIN stores s ON s.id=o.store_id WHERE o.id=?").bind(id).first();
        if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider"},403);
        if(!["picked_up","out_for_delivery"].includes(o.status))return response({success:false,message:"Order must be picked up before completion"},409);
        if(o.delivery_latitude==null||o.delivery_longitude==null||o.store_lat==null||o.store_lng==null)return response({success:false,message:"Order delivery coordinates are missing; Admin must correct the order"},409);
        const km=distance(Number(o.store_lat),Number(o.store_lng),Number(o.delivery_latitude),Number(o.delivery_longitude));
        const earning=min+Math.ceil(Math.max(0,km-included))*extra;
        const upd=await env.DB.prepare("UPDATE orders SET status='delivered',updated_at=?,delivery_proof_photo=?,distance_km=?,rider_earning_paise=? WHERE id=? AND rider_id=? AND status IN ('picked_up','out_for_delivery')").bind(now,proof||null,km,earning,id,a.user.id).run();
        if(upd.meta.changes!==1)return response({success:false,message:"Order status changed during completion; refresh and retry"},409);
        await env.DB.batch([
          env.DB.prepare("INSERT INTO delivery_earnings (id,rider_id,order_id,amount_paise,status,created_at) VALUES (?,?,?,?,'pending',?)").bind(crypto.randomUUID(),a.user.id,id,earning,now),
          env.DB.prepare("INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,a.user.id,o.status,"delivered","Rider marked delivery complete",now)
        ]);
        completed.push({orderId:id,earningPaise:earning,distanceKm:Number(km.toFixed(2))});
      }
      return response({success:true,completed,deliveredAt:now});
    }
    // RIDER: ORDER LIVE LOCATION UPDATE + OPTIONAL TRAIL.
    const orderLocMatch=url.pathname.match(/^\/api\/orders\/([^/]+)\/location$/);
    if(orderLocMatch && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const id=decodeURIComponent(orderLocMatch[1]),b=await request.json().catch(()=>({}));
      const lat=Number(b.lat),lng=Number(b.lng),accuracy=b.accuracy==null?null:Number(b.accuracy);
      if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)return response({success:false,message:"Invalid GPS coordinates"},400);
      const own=await env.DB.prepare("SELECT id,status FROM orders WHERE id=? AND rider_id=? AND status IN ('picked_up','out_for_delivery')").bind(id,a.user.id).first();
      if(!own)return response({success:false,message:"Active order not assigned to this rider"},403);
      const now=new Date(Number(b.timestamp)||Date.now()).toISOString();
      await env.DB.prepare("UPDATE orders SET rider_latitude=?,rider_longitude=?,rider_accuracy=?,updated_at=? WHERE id=? AND rider_id=?").bind(lat,lng,accuracy,now,id,a.user.id).run();
      if(b.saveTrail===true)await env.DB.prepare("INSERT INTO rider_order_location_history (id,order_id,rider_id,latitude,longitude,accuracy,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,a.user.id,lat,lng,accuracy,now).run();
      return response({success:true,orderId:id,updatedAt:now});
    }


    // Original Rider app pickup verification route. The 4-digit code is deterministic from order ID,
    // matching the app's SecurityUtils.getStorePickupCode; only its SHA-256 hash is stored in D1.
    const riderPickupMatch=url.pathname.match(/^\/api\/orders\/([^/]+)\/pickup-verify$/);
    if(riderPickupMatch && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const id=decodeURIComponent(riderPickupMatch[1]),b=await request.json().catch(()=>({}));
      const codeValue=String(b.pickupCode||"").trim();
      if(!/^\d{4}$/.test(codeValue))return response({success:false,message:"4-digit store pickup code required"},400);
      let h=0;for(const ch of id)h=(Math.imul(h,31)+ch.charCodeAt(0))|0;
      const expected=String((h===-2147483648?0:Math.abs(h))%9000+1000);
      if(codeValue!==expected)return response({success:false,message:"Incorrect pickup code"},403);
      const order=await env.DB.prepare("SELECT id,status,rider_id FROM orders WHERE id=? AND rider_id=?").bind(id,a.user.id).first();
      if(!order)return response({success:false,message:"Order is not assigned to this rider"},403);
      if(order.status!=="ready_for_pickup")return response({success:false,message:"Order is not ready for pickup"},409);
      const now=new Date(Number(b.timestamp)||Date.now()).toISOString(),expiry=new Date(Number(b.deliveryOtpExpiresAt)||Date.now()+86400000).toISOString();
      const upd=await env.DB.prepare("UPDATE orders SET status='picked_up',pickup_code_hash=NULL,pickup_verified_at=?,cancellation_locked=1,delivery_otp_expires_at=?,updated_at=? WHERE id=? AND rider_id=? AND status='ready_for_pickup'").bind(now,expiry,now,id,a.user.id).run();
      if(upd.meta.changes!==1)return response({success:false,message:"Order changed; refresh and retry"},409);
      await env.DB.prepare("INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,a.user.id,"ready_for_pickup","picked_up","4-digit pickup code verified by Rider app",now).run();
      return response({success:true,message:"Pickup verified and order locked",orderId:id,status:"picked_up"});
    }

    return response({
      success: false,
      message: "API endpoint not found"
    }, 404);
  }
};