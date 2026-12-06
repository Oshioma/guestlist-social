// POST /magic/sign-out — end the session and return to Magic's sign-in page,
// which clears every saved form draft on this device. POST-only so a
// third-party page can't sign someone out with an <img> tag.

import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  await supabase.auth.signOut();
  return NextResponse.redirect(new URL("/magic/sign-in?signed_out=1", request.url), { status: 303 });
}
