import { mount } from "svelte";
import { installHostThemeBridge } from "@shared/themeSync";
import { installMockHost } from "./mocks/mockDbxHost";
import App from "./App.svelte";
import "./app.css";

// The mock keeps the UI demoable in a plain browser. Dev mode always gets
// it; the production build only when ?mock=1 is passed explicitly.
const wantsMock = import.meta.env.DEV || new URLSearchParams(location.search).get("mock") === "1";
if (wantsMock) installMockHost();

installHostThemeBridge();

mount(App, { target: document.getElementById("app")! });
