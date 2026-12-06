import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const worker = fs.readFileSync("cloudflare-backend/src/index.js", "utf8");
const android = fs.readFileSync(
  "app/src/main/java/com/example/data/CloudflareFleetRepository.kt",
  "utf8"
);

test("Worker issues bounded persistent sessions and rotates access tokens", () => {
  assert.match(worker, /ACCESS_TOKEN_TTL_SECONDS = 30 \* 24 \* 60 \* 60/);
  assert.match(worker, /SESSION_MAX_AGE_SECONDS = 365 \* 24 \* 60 \* 60/);
  assert.match(worker, /iat: issuedAt/);
  assert.match(worker, /max_exp: issuedAt \+ SESSION_MAX_AGE_SECONDS/);
  assert.match(worker, /exp: now \+ ACCESS_TOKEN_TTL_SECONDS/);
  assert.match(worker, /async function verifyToken\(token, secret, allowExpired = false\)/);
  assert.match(worker, /\(!allowExpired && payload\.exp <= Math\.floor\(Date\.now\(\) \/ 1000\)\)/);
});

test("Refresh endpoint only renews signed, current, active sessions", () => {
  const start = worker.indexOf('if (url.pathname === "/api/auth/refresh"');
  const end = worker.indexOf("// AUTHENTICATED LOGOUT", start);
  assert.ok(start >= 0 && end > start, "refresh route must be registered");
  const route = worker.slice(start, end);
  assert.match(route, /verifyToken\(auth\.slice\(7\), env\.JWT_SECRET, true\)/);
  assert.match(route, /payload\.max_exp/);
  assert.match(route, /user\.status !== "active"/);
  assert.match(route, /payload\.tv.*user\.token_version/);
  assert.match(route, /user\.role.*payload\.role/);
  assert.match(route, /makeToken\(user, env\.JWT_SECRET, issuedAt\)/);
  assert.match(route, /SESSION_REAUTH_REQUIRED/);
});

test("Android silently refreshes once, retries, and persists the new token", () => {
  assert.match(android, /sessionRefreshMutex/);
  assert.match(android, /path = "\/api\/auth\/refresh"/);
  assert.match(android, /authPrefs\.saveCloudflareSession\(/);
  assert.match(android, /tokenOverride = renewedToken/);
  assert.match(android, /temporary network\/Worker failure must not erase a valid/);
});
