import { createClient } from "@supabase/supabase-js";

// Public values from Supabase → Project Settings → API. The publishable key is
// meant to be public; row-level security in schema.sql protects the data.
const hostedUrl = "https://oqbbhjzhxcjpbaajvvzn.supabase.co";
const hostedKey = "sb_publishable_j4JNxDDrMcRM0n7bqa2cdA_gKMV-uW5";

const url = import.meta.env.VITE_SUPABASE_URL;
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
if (Boolean(url) !== Boolean(publishableKey)) {
    throw new Error("Set both VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY for a custom Supabase project.");
}
export const db = createClient(url || hostedUrl, publishableKey || hostedKey);
