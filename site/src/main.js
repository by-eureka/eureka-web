// Sign-in links may land here (the Site URL) instead of /app/; pass the
// session on to the app rather than dropping it.
if (/access_token=|error_description=/.test(location.hash) || /[?&]code=/.test(location.search)) {
    location.replace("/app/" + location.search + location.hash);
}

import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";

mount(App, { target: document.getElementById("app") });
