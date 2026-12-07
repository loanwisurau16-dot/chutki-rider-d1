import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const extract = (start, end) => {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `Missing Worker section: ${start}`);
  return source.slice(a, b);
};

test("Rider registration creates a pending-verification account and sends OTP", () => {
  const route = extract("// RIDER REGISTRATION", "// CUSTOMER REGISTRATION");
  assert.ok(route.includes("email_verification_required) VALUES (?,?,?,?,?,'rider','active',1)"));
  assert.ok(route.includes('issueCustomerAuthCode(env, {id,email,name}, "VERIFY_EMAIL")'));
  assert.ok(route.includes("requiresEmailVerification:true"));
  assert.ok(route.includes("verificationEmailSent"));
  assert.ok(!route.includes("makeToken("), "Registration must not create a Rider session before verification");
});

test("Rider login is blocked while email verification is pending", () => {
  const route = extract("// CUSTOMER LOGIN", "// RIDER EMAIL VERIFICATION:");
  assert.ok(route.includes("email_verified_at"));
  assert.ok(route.includes("riderEmailUnverified"));
  assert.ok(route.includes("customerEmailUnverified"));
  assert.ok(route.includes('code:"EMAIL_VERIFICATION_REQUIRED"'));
});

test("Legacy unverified Rider login automatically issues an OTP and respects cooldown", () => {
  const route = extract("// CUSTOMER LOGIN", "// RIDER EMAIL VERIFICATION:");
  const riderBranchStart = route.indexOf("if (riderEmailUnverified)");
  const customerBranchStart = route.indexOf("if (customerEmailUnverified)", riderBranchStart);
  assert.ok(riderBranchStart >= 0 && customerBranchStart > riderBranchStart);
  const riderBranch = route.slice(riderBranchStart, customerBranchStart);
  const storeBranchStart = route.indexOf("if (storeEmailUnverified)", customerBranchStart);
  const customerBranch = route.slice(customerBranchStart, storeBranchStart > customerBranchStart ? storeBranchStart : undefined);
  assert.ok(riderBranch.includes('issueCustomerAuthCode(env, user, "VERIFY_EMAIL")'));
  assert.ok(riderBranch.includes("verificationEmailSent"));
  assert.ok(riderBranch.includes("verificationRateLimited"));
  assert.ok(riderBranch.includes("A 6-digit code was sent"));
  assert.ok(riderBranch.includes("tap Resend Code"));
  assert.ok(!customerBranch.includes('issueCustomerAuthCode(env, user, "VERIFY_EMAIL")'),
    "Customer login behavior must not be changed by Rider auto-send");
});

test("Rider resend route is role-scoped, rate-limited and supports legacy unverified emails", () => {
  const route = extract(
    'if (url.pathname === "/api/auth/rider/resend-verification"',
    'if (url.pathname === "/api/auth/rider/verify-email"'
  );
  assert.ok(route.includes("role='rider'"));
  assert.ok(route.includes("email_verified_at IS NULL"));
  assert.ok(route.includes("issueCustomerAuthCode(env, account, \"VERIFY_EMAIL\")"));
});

test("Rider OTP verification is expiring, attempt-limited, atomic and returns a Rider JWT", () => {
  const route = extract(
    'if (url.pathname === "/api/auth/rider/verify-email"',
    "// CUSTOMER EMAIL VERIFICATION AND PASSWORD RESET OTP ROUTES"
  );
  assert.ok(route.includes("role='rider'"));
  assert.ok(route.includes("verifyCustomerAuthCode(env, account.id, \"VERIFY_EMAIL\", otp)"));
  assert.ok(route.includes("expires_at>? AND attempts<5"));
  assert.ok(route.includes("env.DB.batch(["));
  assert.ok(route.includes("email_verification_required=0"));
  assert.ok(route.includes("makeToken(verifiedUser, env.JWT_SECRET)"));
  assert.ok(route.includes('role:"rider"'));
});


test("Store password login sends a verification OTP and withholds the JWT", () => {
  const route = extract("// CUSTOMER LOGIN", "// RIDER EMAIL VERIFICATION:");
  assert.ok(route.includes("storeEmailUnverified"));
  assert.ok(route.includes('issueCustomerAuthCode(env, user, "VERIFY_EMAIL")'));
  assert.ok(route.includes('code:"EMAIL_VERIFICATION_REQUIRED"'));
  assert.ok(route.includes("store_email_verification_send_failed"));
});

test("Store resend endpoint is role-scoped and rate-limited", () => {
  const route = extract(
    'if (url.pathname === "/api/auth/store/resend-verification"',
    'if (url.pathname === "/api/auth/store/verify-email"'
  );
  assert.ok(route.includes("role='store'"));
  assert.ok(route.includes("email_verified_at IS NULL"));
  assert.ok(route.includes('issueCustomerAuthCode(env, account, "VERIFY_EMAIL")'));
  assert.ok(route.includes("sent:Boolean(issued.sent)"));
});

test("Store OTP verification expires, limits attempts, commits atomically and returns a Store JWT", () => {
  const route = extract(
    'if (url.pathname === "/api/auth/store/verify-email"',
    "// CUSTOMER EMAIL VERIFICATION AND PASSWORD RESET OTP ROUTES"
  );
  assert.ok(route.includes("role='store'"));
  assert.ok(route.includes('verifyCustomerAuthCode(env, account.id, "VERIFY_EMAIL", otp)'));
  assert.ok(route.includes("expires_at>? AND attempts<5"));
  assert.ok(route.includes("env.DB.batch(["));
  assert.ok(route.includes("email_verification_required=0"));
  assert.ok(route.includes("makeToken(verifiedUser, env.JWT_SECRET)"));
  assert.ok(route.includes('role:"store"'));
});

test("All authenticated Store Worker routes require email verification", () => {
  const gate = extract("async function getAuthUser(request, env)", "function checkRole(user, allowedRoles)");
  assert.ok(gate.includes("email_verification_required"));
  assert.ok(gate.includes("email_verified_at"));
  assert.ok(gate.includes('userRole === "store"'));
  assert.ok(gate.includes('code:"EMAIL_VERIFICATION_REQUIRED"'));
});

test("Store operational APIs stay locked until Admin approves the Store profile", () => {
  const gate = extract("async function getAuthUser(request, env)", "function checkRole(user, allowedRoles)");
  assert.ok(gate.includes('code:"STORE_APPROVAL_REQUIRED"'));
  assert.ok(gate.includes("SELECT status,approved,suspended FROM stores WHERE owner_id=?"));
  assert.ok(gate.includes("Number(store.approved) !== 1"));
  assert.ok(gate.includes('requestUrl.pathname === "/api/store/profile"'));
  assert.ok(gate.includes('requestUrl.pathname === "/api/auth/logout"'));
});

test("Admin Rider assignment requires Admin approval and email verification", () => {
  const route = extract(
    'if (url.pathname === "/api/admin/orders/assign-rider"',
    "// ADMIN: LIST RIDERS (read-only)"
  );
  assert.ok(route.includes("Number(rider.approved) !== 1"));
  assert.ok(route.includes("Number(rider.suspended) === 1"));
  assert.ok(route.includes("email_verification_required"));
  assert.ok(route.includes("Selected Rider must verify their email"));
});

test("Revoking Rider approval or suspending them protects accepted work and releases only unaccepted work", () => {
  const route = extract(
    'if (url.pathname === "/api/admin/riders/update"',
    "// ADMIN: RESET RIDER PASSWORD"
  );
  assert.ok(route.includes("approved === 0 || suspended === 1"));
  assert.ok(route.includes("blockedWork"));
  assert.ok(route.includes("rider_accepted_at IS NOT NULL"));
  assert.ok(route.includes("RIDER_HAS_ACCEPTED_ACTIVE_ORDERS"));
  assert.ok(route.includes("UPDATE orders SET rider_id=NULL"));
  assert.ok(route.includes("rider_accepted_at IS NULL AND pickup_verified_at IS NULL"));
  assert.ok(!route.includes("lower(status) NOT IN ('delivered','cancelled')"));
});

test("Admin Store application approval creates a verification-required account", () => {
  const route = extract(
    "// ADMIN: STORE PARTNER APPLICATION REVIEW",
    "// ADMIN MUTATIONS: authenticated and D1-backed."
  );
  assert.ok(route.includes("email_verification_required)"));
  assert.ok(route.includes("SELECT ?,email,password_hash,name,phone,'store','active',1"));
  assert.ok(route.includes('issueCustomerAuthCode(env, {'));
  assert.ok(route.includes("requiresEmailVerification:true") || route.includes("requiresEmailVerification"));
  assert.ok(route.includes('storeStatus:"active",storeApproved:true'));
  assert.ok(route.includes("upi_id,'active',1,0,0"));
  assert.ok(route.includes("requiresEmailVerification:true"));
  assert.ok(!route.includes("Admin must still approve the Store profile separately"));
});


test("Every Rider operational route requires approval and verified email", () => {
  const gate = extract("async function checkRiderOperationalAccess(user, env)", "export default {");
  assert.ok(gate.includes("RIDER_NOT_APPROVED"));
  assert.ok(gate.includes('code:"EMAIL_VERIFICATION_REQUIRED"'));
  assert.ok(gate.includes("email_verification_required"));
  assert.ok(gate.includes("email_verified_at"));
});

test("Admin assignment atomically rechecks Rider approval and email verification", () => {
  const route = extract(
    'if (url.pathname === "/api/admin/orders/assign-rider"',
    "// ADMIN: LIST RIDERS (read-only)"
  );
  assert.ok(route.includes("rp.approved=1"));
  assert.ok(route.includes("rp.suspended=0"));
  assert.ok(route.includes("u.email_verified_at IS NOT NULL"));
  assert.ok(route.includes("u.email_verification_required"));
  assert.ok(route.includes("assignment.meta?.changes"));
});

test("Pass-order reassignment preserves whole checkout groups and rechecks replacement Rider eligibility atomically", () => {
  const route = extract(
    'if(url.pathname==="/api/rider/pass-orders"',
    "// RIDER: START THE DELIVERY LEG"
  );
  assert.ok(route.includes("rp.approved=1"));
  assert.ok(route.includes("rp.suspended=0"));
  assert.ok(route.includes("u.email_verified_at IS NOT NULL"));
  assert.ok(route.includes("u.email_verification_required"));
  assert.ok(route.includes("env.DB.batch(statements)"));
  assert.ok(route.includes("RIDER_PASS_GROUP_GUARD"));
  assert.ok(route.includes("COALESCE(NULLIF(batch_group_id,''),id)=?"));
  assert.ok(route.includes("rider_accepted_at!=null"));
  assert.ok(route.includes("result[i*2]?.meta?.changes"));
});

test("Rider sync does not expose assigned orders to pending or unverified Riders", () => {
  assert.ok(source.includes("rp.approved=1 AND rp.suspended=0 AND u.email_verified_at IS NOT NULL"));
  assert.ok(source.includes("COALESCE(u.email_verification_required,0)=0"));
});

test("Admin fleet status and Rider pass-over require a fresh verified heartbeat", () => {
  const admin = extract(
    'if (url.pathname === "/api/admin/riders" && request.method === "GET")',
    'if (url.pathname === "/api/rider/sync" && request.method === "GET")'
  );
  assert.ok(admin.includes("rp.last_seen"), "Admin rider API must return the last GPS heartbeat");
  assert.ok(admin.includes("datetime(rp.last_seen)>=datetime('now','-30 seconds')"), "Admin Online must require a recent heartbeat");
  assert.ok(admin.includes("AND u.email_verified_at IS NOT NULL"), "Unverified Riders must not appear operationally online");
  assert.ok(admin.includes("COALESCE(u.email_verification_required,0)=0"), "Pending email verification must block Online status");
  assert.ok(admin.includes("END AS online"), "Admin API must expose derived live Online status instead of the stale database flag");

  const pass = extract(
    'if(url.pathname==="/api/rider/pass-orders"',
    "// RIDER: START THE DELIVERY LEG"
  );
  assert.ok(pass.includes("rp.last_seen IS NOT NULL"), "Pass-over candidates must have a GPS heartbeat");
  assert.ok(pass.includes("datetime(rp.last_seen)>=datetime('now','-30 seconds')"), "Pass-over must exclude stale GPS candidates");
});
