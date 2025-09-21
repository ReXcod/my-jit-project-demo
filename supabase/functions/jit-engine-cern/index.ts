// This is the JIT Engine for your Supabase project.
// It creates and destroys real Postgres roles for every request to your "CERN" table.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { Pool } from "https://deno.land/x/postgres@v0.17.0/mod.ts";

// This is the template role you created in the Supabase dashboard.
const JIT_TEMPLATE_ROLE = "jit_template_user";

const sendResponse = (data: object, status: number = 200) => {
  return new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json", "Connection": "keep-alive" }, // Keep-alive for performance
    status,
  });
};

serve(async (req) => {
  const { action, payload } = await req.json();
  const log = [];
  const tableName = '"CERN"'; // Use quotes to handle the table name case-sensitively

  // --- CONTEXTUAL ENGINE ---
  log.push(`[ENGINE] Received request for action: '${action}'. Analyzing policy...`);
  if (action === "delete_all_data") {
    log.push("[ENGINE] ❌ ACCESS DENIED: Policy violation! Destructive commands are forbidden.");
    return sendResponse({ log, result: "Forbidden: Destructive commands are not allowed." }, 403);
  } else {
    log.push("[ENGINE] ✅ Policy passed: Action is not on the deny-list.");
  }

  // --- CREDENTIAL BROKER ---
  const dbUrl = Deno.env.get("SUPABASE_DB_URL")!;
  if (!dbUrl) {
    log.push("[ERROR] CRITICAL: SUPABASE_DB_URL secret is not set in the Supabase dashboard.");
    return sendResponse({ log, result: "Server configuration error." }, 500);
  }

  const tempUser = `jit_user_${Date.now()}`;
  const tempPassword = `pwd_${crypto.randomUUID()}`;
  let resultData = null;
  
  const adminPool = new Pool(dbUrl, 3, true);
  const adminConnection = await adminPool.connect();

  try {
    // 1. CREATE the temporary role, inheriting from our secure template
    log.push(`[BROKER] Provisioning temporary role: ${tempUser}...`);
    await adminConnection.queryObject(`CREATE ROLE ${tempUser} WITH LOGIN PASSWORD '${tempPassword}' IN ROLE ${JIT_TEMPLATE_ROLE};`);
    log.push(`[BROKER] ✅ Role '${tempUser}' created.`);

    // 2. CREATE a new, temporary connection pool for this JIT user
    const jitConnectionString = `postgres://${tempUser}:${tempPassword}@${new URL(dbUrl).host}:${new URL(dbUrl).port}/${new URL(dbUrl).pathname.substring(1)}`;
    const jitPool = new Pool(jitConnectionString, 2, true);
    const jitConnection = await jitPool.connect();

    try {
        // 3. EXECUTE the query using the limited-privilege connection
        log.push(`[JIT-CLIENT] Executing query as '${tempUser}'...`);
        if (action === "fetch_random_event") {
            const result = await jitConnection.queryObject(`SELECT * FROM public.${tableName} ORDER BY RANDOM() LIMIT 1;`);
            resultData = result.rows[0];
            if (!resultData) throw new Error(`Could not fetch a random event from the table.`);
        } else if (action === "update_event_status") {
            // Ensure you have a 'Status' column in your CERN table for this to work
            const result = await jitConnection.queryObject(`UPDATE public.${tableName} SET "Status" = '${payload.new_status}' WHERE "EventId" = ${payload.id} RETURNING *;`);
            resultData = result.rows[0];
            if (!resultData) throw new Error(`Event with ID ${payload.id} not found for update.`);
        }
        log.push(`[JIT-CLIENT] ✅ Query successful.`);
    } finally {
        // Ensure the temporary user's connection is always closed
        await jitConnection.release();
        await jitPool.end();
    }

  } catch (error) {
    log.push(`[ERROR] ${error.message}`);
    const status = error.message.includes("not found") ? 404 : 500;
    return sendResponse({ log, result: `Error: ${error.message}` }, status);

  } finally {
    // 4. DESTROY the temporary role - this ALWAYS runs
    log.push(`[BROKER] Revoking temporary role '${tempUser}'...`);
    await adminConnection.queryObject(`DROP ROLE IF EXISTS ${tempUser};`);
    log.push(`[BROKER] ✅ Role '${tempUser}' destroyed.`);
    await adminConnection.release();
    await adminPool.end();
    log.push("[COMPLETE] JIT Lifecycle Finished.");
  }
  
  return sendResponse({ log, result: resultData });
});

