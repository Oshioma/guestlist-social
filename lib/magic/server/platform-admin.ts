import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

/** Platform-operator check for /magic/admin and support tools. Fails closed. */
export async function isMagicPlatformAdmin(userId: string): Promise<boolean> {
  try {
    const admin = createAdminClient();
    const { data } = await admin.from("magic_platform_admins").select("user_id").eq("user_id", userId).maybeSingle();
    return !!data;
  } catch {
    return false;
  }
}
