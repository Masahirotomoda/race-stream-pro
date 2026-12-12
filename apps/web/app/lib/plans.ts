import { createClient } from "@/app/lib/supabase/server";

export type Plan = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  price_per_15m: number;
  is_active: boolean;
};

export async function getPlans(): Promise<Plan[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("plans")
    .select("*")
    .eq("is_active", true)
    .order("price_per_15m", { ascending: true });
  if (error) throw new Error(error.message);
  return data ?? [];
}

export async function getPlan(key: string): Promise<Plan | null> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("plans")
    .select("*")
    .eq("key", key)
    .single();
  if (error) return null;
  return data;
}

// 料金計算は app/lib/pricing.ts に一本化している（クライアントからも使うため）。
// 既存の import 経路を壊さないよう、ここから再エクスポートする。
export { calcPrice, blocksForMinutes, billableBlocks, unitPrice } from "./pricing";
