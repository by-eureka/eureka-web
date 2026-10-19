import { mount } from "svelte";
import "../app.css";
import "./workbench.css";
import App from "./App.svelte";

mount(App, { target: document.getElementById("app") });
