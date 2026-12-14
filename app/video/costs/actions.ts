"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getMemberAccess } from "@/lib/auth/permissions";
import { createClient } from "@/lib/supabase/server";

type Result = { ok: true } | { ok: false; error: string };

// Admins only; RLS (video_is_admin) enforces the same on every table.
async function admin(): Promise<boolean> {
  const access = await getMemberAccess();
  return access?.role === "admin";
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date");

const FixedInput = z.object({
  id: z.string().uuid().nullable(),
  name: z.string().trim().min(1, "Give it a name").max(80),
  monthlyUsd: z.coerce.number().min(0, "Can't be negative").max(99999),
  note: z.string().trim().max(300).default(""),
  startedOn: day,
});

export async function saveFixedCost(input: z.input<typeof FixedInput>): Promise<Result> {
  if (!(await admin())) return { ok: false, error: "Only admins can change running costs" };
  const parsed = FixedInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the details" };
  const { id, name, monthlyUsd, note, startedOn } = parsed.data;
  const supabase = await createClient();
  const values = { name, monthly_usd: monthlyUsd, note, started_on: startedOn, updated_at: new Date().toISOString() };
  const { error } = id
    ? await supabase.from("video_fixed_costs").update(values).eq("id", id)
    : await supabase.from("video_fixed_costs").insert(values);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video/costs");
  return { ok: true };
}

// Stop paying for a plan from today: past months keep counting it.
export async function stopFixedCost(id: string, stopped: boolean): Promise<Result> {
  if (!(await admin())) return { ok: false, error: "Only admins can change running costs" };
  if (!z.string().uuid().safeParse(id).success) return { ok: false, error: "Not found" };
  const supabase = await createClient();
  const today = new Date().toISOString().slice(0, 10);
  const { data: row } = await supabase.from("video_fixed_costs").select("started_on").eq("id", id).maybeSingle();
  if (!row) return { ok: false, error: "Not found" };
  const endedOn = stopped ? (today < row.started_on ? row.started_on : today) : null;
  const { error } = await supabase
    .from("video_fixed_costs")
    .update({ ended_on: endedOn, updated_at: new Date().toISOString() })
    .eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video/costs");
  return { ok: true };
}

// For mistakes: removes the plan from every month.
export async function deleteFixedCost(id: string): Promise<Result> {
  if (!(await admin())) return { ok: false, error: "Only admins can change running costs" };
  if (!z.string().uuid().safeParse(id).success) return { ok: false, error: "Not found" };
  const supabase = await createClient();
  const { error } = await supabase.from("video_fixed_costs").delete().eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video/costs");
  return { ok: true };
}

const RatesInput = z
  .array(z.object({ key: z.string().min(1).max(120), usd: z.coerce.number().min(0, "Prices can't be negative").max(99999) }))
  .max(100);

export async function saveCostRates(input: z.input<typeof RatesInput>): Promise<Result> {
  if (!(await admin())) return { ok: false, error: "Only admins can change prices" };
  const parsed = RatesInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the prices" };
  const supabase = await createClient();
  for (const r of parsed.data) {
    const { error } = await supabase
      .from("video_cost_rates")
      .update({ usd: r.usd, updated_at: new Date().toISOString() })
      .eq("key", r.key);
    if (error) return { ok: false, error: error.message };
  }
  revalidatePath("/video/costs");
  return { ok: true };
}
