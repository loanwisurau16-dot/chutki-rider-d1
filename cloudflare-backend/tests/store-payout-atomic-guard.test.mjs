import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here=path.dirname(fileURLToPath(import.meta.url));
const worker=fs.readFileSync(path.resolve(here,"../src/index.js"),"utf8");
const schema=fs.readFileSync(path.resolve(here,"../schema.sql"),"utf8");
const migration=fs.readFileSync(path.resolve(here,"../migrations/0011_unique_store_paid_reference.sql"),"utf8");
const globalReferenceMigration=fs.readFileSync(path.resolve(here,"../migrations/0012_global_payout_payment_references.sql"),"utf8");
const start=worker.indexOf('if (b.action === "store-payout-create")');
const end=worker.indexOf('if (b.action === "payout-update")',start);
assert.ok(start>=0&&end>start,"Store payout create action is missing");
const route=worker.slice(start,end);

test("Store payouts recalculate full D1 balance and historical commission inside the atomic insert",()=>{
  for(const token of [
    "getStoreUnpaidBalancePaise(env,sid)",
    "INSERT INTO store_payouts(",
    "SELECT ?,?,?, 'PAID'",
    "json_each(json_extract(cfg.value_json,'$.commissionHistory'))",
    "julianday(o.created_at)",
    "LOWER(o.status)='delivered'",
    "LOWER(o.payment_status) IN ('paid','verified','completed')",
    "UPPER(status)='PAID'",
    "UPPER(status) IN ('PENDING','APPROVED','PROCESSING')",
    "AND NOT EXISTS(",
    "const statements = [",
    "env.DB.batch(statements)",
    "Number(results?.[0]?.meta?.changes||0)!==1",
    "STORE_PAYOUT_BALANCE_CHANGED",
    "STORE_PAYOUT_EXCEEDS_BALANCE"
  ]) assert.ok(route.includes(token),"Missing atomic Store payout safeguard: "+token);
  assert.ok(!route.includes('VALUES(?, ?, ?, \'PAID\''),"Store payout must not use an unconditional VALUES insert");
});

test("Paid Store payout references have a case-insensitive unique database guard",()=>{
  const index="idx_store_payouts_unique_paid_reference";
  assert.ok(schema.includes(index),"Fresh schema is missing the paid-reference index");
  assert.ok(migration.includes(index),"Production migration is missing the paid-reference index");
  assert.ok(migration.includes("lower(payment_reference)"));
  assert.ok(migration.includes("UPPER(status)='PAID'"));
  assert.ok(globalReferenceMigration.includes("CREATE TABLE IF NOT EXISTS payout_payment_references"));
  assert.ok(globalReferenceMigration.includes("reference_norm TEXT PRIMARY KEY"));
});

test("Admin Store payout projection includes the current Store phone and receiving UPI ID",()=>{
  const dashboardStart=worker.indexOf('if (url.pathname === "/api/admin/dashboard-data"');
  const queryStart=worker.indexOf('SELECT sp.id,sp.store_id,s.name AS store_name',dashboardStart);
  assert.ok(dashboardStart>=0&&queryStart>dashboardStart,"Admin dashboard Store payout query is missing");
  // Stop at a fixed-size SQL window instead of matching the closing quote/
  // parenthesis shape, which can vary between prepare("...").all() and templates.
  const query=worker.slice(queryStart,queryStart+900);
  assert.ok(query.includes("s.phone AS store_phone"),"Admin payout query must include the Store phone");
  assert.ok(query.includes("s.upi_id AS store_upi_id"),"Admin payout query must include the current Store UPI ID");
});
