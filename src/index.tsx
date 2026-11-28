import { render } from "solid-js/web";
import { HashRouter } from "@solidjs/router";
import "@fontsource-variable/bricolage-grotesque/wdth.css";
import "@fontsource-variable/onest";
import App from "./App";
import { markDevice } from "./lib/device";
import { installGuard } from "./lib/guard";
import "./styles.css";

markDevice();
installGuard();

// The website keeps its own page on the device so downloads play offline (see public/sw.js).
// The apps carry their page with them and need none.
const inApp = "__TAURI_INTERNALS__" in window;
if (import.meta.env.PROD && !inApp && "serviceWorker" in navigator && location.protocol === "https:") {
  window.addEventListener(
    "load",
    () => void navigator.serviceWorker.register("./sw.js").catch(() => undefined),
  );
}

const root = document.getElementById("root");
if (root) {
  render(
    () => (
      <HashRouter>
        <App />
      </HashRouter>
    ),
    root,
  );
}
