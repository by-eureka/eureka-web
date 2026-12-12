// Sign-in plumbing shared by the shell and the pages: where to come back to
// after signing in (kept in sessionStorage across the redirect) and Sign in with
// TACC (Tapis), the only way in. It runs on our server (tapis_auth.py) and comes
// back to /app/signin#tapis=<one-time token>; the shell then returns to the
// remembered page. Supabase refuses a session started any other way
// (schema-lockdown.sql), so there is no other flow to offer here.
import { db } from "../../lib/supabase.js";
import { href } from "./router.js";

const KEY = "wb.returnTo";

// Call before going to the sign-in page (click handlers on "Sign in" links).
export function rememberReturn() {
    try {
        const here = location.pathname + location.search + location.hash;
        if (!here.startsWith(href("signin"))) sessionStorage.setItem(KEY, here);
    } catch { /* storage unavailable */ }
}

export function takeReturnTo() {
    try {
        const v = sessionStorage.getItem(KEY);
        sessionStorage.removeItem(KEY);
        return v && v.startsWith("/app") ? v : null;
    } catch { return null; }
}

export const signInHref = href("signin");

// Sign in with Tapis: the server does the OAuth exchange, then sends the browser back with a
// one-time Supabase sign-in token in the fragment (never sent to any server).
export const tapisLoginHref = "/auth/tapis/login";

// On /app/signin: redeem #tapis=<token hash> for a session, or return #tapis_error.
// Returns null when the fragment has neither.
export async function finishTapisSignIn() {
    const params = new URLSearchParams(location.hash.slice(1));
    const tokenHash = params.get("tapis"), failure = params.get("tapis_error");
    if (!tokenHash && !failure) return null;
    history.replaceState(null, "", location.pathname + location.search);
    if (failure) return { error: failure };
    try {
        const { error } = await db.auth.verifyOtp({ token_hash: tokenHash, type: "magiclink" });
        return error ? { error: error.message } : { error: null };
    } catch {
        return { error: "Could not finish signing in. Use the TACC sign-in link to try again." };
    }
}
