import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function route(startMarker, endMarker) {
  const start = worker.indexOf(startMarker);
  const end = worker.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, "Missing Worker route: " + startMarker);
  return worker.slice(start, end);
}

const groupCountSql = "checkout_store_count";

test("Rider sync sends the authoritative D1 checkout group id used by TripGroup", () => {
  const sync = route('if (url.pathname === "/api/rider/sync"', "// RIDER KYC:");
  assert.ok(sync.includes("o.batch_group_id"), "Rider D1 query must select batch_group_id");
  assert.ok(sync.includes("batchGroupId:String(o.batch_group_id||o.id)"), "Every Rider order must expose a stable batchGroupId, including legacy fallback");
});

test("Store order response exposes the shared checkout group and active Store-order count", () => {
  const store = route('url.pathname === "/api/store/orders"', "// STORE: MARK ORDER READY FOR PICKUP");
  assert.ok(store.includes("o.batch_group_id"), "Store D1 query must select batch_group_id");
  assert.ok(store.includes(groupCountSql), "Store response must include active child-order count");
});

test("Admin order response exposes the shared checkout group and active Store-order count", () => {
  const admin = route('url.pathname === "/api/admin/orders"', "// ADMIN: FULL-LEDGER FINANCIAL SUMMARY");
  assert.ok(admin.includes("o.batch_group_id"), "Admin D1 query must select batch_group_id");
  assert.ok(admin.includes(groupCountSql), "Admin response must include active child-order count");
});

test("Store and Admin order polling return cursor deltas and explicit removals", () => {
  const store = route('url.pathname === "/api/store/orders"', "// STORE: MARK ORDER READY FOR PICKUP");
  const admin = route('url.pathname === "/api/admin/orders"', "// ADMIN: FULL-LEDGER FINANCIAL SUMMARY");
  for (const [name, body] of [["Store", store], ["Admin", admin]]) {
    assert.ok(body.includes("order_change_events"), name + " must read the indexed order-change event stream");
    assert.ok(body.includes("is_delta:true"), name + " must distinguish delta payloads from full snapshots");
    assert.ok(body.includes("removed_order_ids"), name + " must report deleted or moved-away orders");
    assert.ok(body.includes("not_modified:true"), name + " must return early when the cursor has no changes");
    assert.ok(body.includes("cursor:nextCursor"), name + " must advance only to the last returned event");
  }
  assert.ok(store.includes("WHERE scope=? AND id>?"), "Store delta must be scoped to the authenticated Store");
  assert.ok(admin.includes("scope='__admin__' AND id>?"), "Admin delta must use its protected global scope");
});

test("Incremental order reads stay below D1's 100 bound-parameter cap for 200-event batches", () => {
  const store = route('url.pathname === "/api/store/orders"', "// STORE: MARK ORDER READY FOR PICKUP");
  const admin = route('url.pathname === "/api/admin/orders"', "// ADMIN: FULL-LEDGER FINANCIAL SUMMARY");
  assert.ok(store.includes("o.id IN (SELECT value FROM json_each(?))"), "Store delta must bind changed IDs as one JSON parameter");
  assert.ok(admin.includes("o.id IN (SELECT value FROM json_each(?))"), "Admin delta must bind changed IDs as one JSON parameter");
  assert.ok(admin.includes("path IN (SELECT value FROM json_each(?))"), "Admin payment-proof lookup must use one JSON parameter");
  assert.ok(admin.includes("order_id IN (SELECT value FROM json_each(?))"), "Admin order-item lookup must use one JSON parameter");
  assert.ok(store.includes("JSON.stringify(changedIds)") && admin.includes("JSON.stringify(changedIds)"), "Order ID arrays must be JSON-encoded before binding");
});
