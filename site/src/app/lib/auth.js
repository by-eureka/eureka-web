// Sign-in plumbing shared by the shell and the pages: where to come back to
// after signing in (kept in sessionStorage across the redirect), and the two
// Supabase flows (magic link, GitHub). Redirects land on /app/ (the Supabase
// allow-list); the shell then returns to the remembered page.
import { db } from "../../lib/supabase.js";
import { href } from "./router.js";

const KEY = "wb.returnTo";

// Call before going to the sign-in page (click handlers on "Sign in" links).
export function rememberReturn() {
    try {
        const here = location.pathname + location.search;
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

export function signInWithGitHub() {
    return db.auth.signInWithOAuth({ provider: "github", options: { redirectTo: location.origin + "/app/" } });
}

export function sendMagicLink(email) {
    return db.auth.signInWithOtp({ email: email.trim(), options: { emailRedirectTo: location.origin + "/app/" } });
}
