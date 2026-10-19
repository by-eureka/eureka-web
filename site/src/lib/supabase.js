import { createClient } from "@supabase/supabase-js";

// Public values from Supabase → Project Settings → API. The publishable key is
// meant to be public; row-level security in schema.sql protects the data.
const url = "https://oqbbhjzhxcjpbaajvvzn.supabase.co";
const publishableKey = "sb_publishable_j4JNxDDrMcRM0n7bqa2cdA_gKMV-uW5";

export const db = createClient(url, publishableKey);
