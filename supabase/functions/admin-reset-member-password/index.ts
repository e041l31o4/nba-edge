import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const authorization = req.headers.get("Authorization") ?? "";
    const token = authorization.replace(/^Bearer\s+/i, "");
    if (!token || token === authorization) return json({ error: "需要管理員登入" }, 401);

    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !anonKey || !serviceRoleKey) {
      console.error("Missing Supabase function environment variables");
      return json({ error: "伺服器尚未完成設定" }, 500);
    }

    const callerClient = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data: callerData, error: callerError } = await callerClient.auth.getUser(token);
    if (callerError || !callerData.user) return json({ error: "登入狀態無效，請重新登入" }, 401);

    const adminClient = createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: callerProfile, error: profileError } = await adminClient
      .from("profiles").select("role").eq("id", callerData.user.id).maybeSingle();
    if (profileError) throw profileError;
    if (callerProfile?.role !== "admin") return json({ error: "只有管理員可以執行此操作" }, 403);

    const body = await req.json().catch(() => ({}));
    const email = String(body?.email ?? "").trim().toLowerCase();
    const newPassword = String(body?.newPassword ?? "");
    if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json({ error: "請輸入有效的會員 Email" }, 400);
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      return json({ error: "新密碼長度需為 8 至 128 個字元" }, 400);
    }

    const { data: targetProfile, error: targetError } = await adminClient
      .from("profiles").select("id,email").ilike("email", email).maybeSingle();
    if (targetError) throw targetError;
    if (!targetProfile?.id) return json({ error: "找不到此 Email 對應的會員帳號" }, 404);
    if (targetProfile.id === callerData.user.id) return json({ error: "請使用個人密碼更新流程修改管理員自己的密碼" }, 400);

    const { error: updateError } = await adminClient.auth.admin.updateUserById(
      targetProfile.id,
      { password: newPassword },
    );
    if (updateError) throw updateError;

    console.info("Admin reset member password", {
      adminUserId: callerData.user.id,
      targetUserId: targetProfile.id,
      targetEmail: targetProfile.email,
      at: new Date().toISOString(),
    });
    return json({ success: true });
  } catch (error) {
    console.error("admin-reset-member-password failed", error);
    return json({ error: error instanceof Error ? error.message : "密碼更新失敗" }, 500);
  }
});
