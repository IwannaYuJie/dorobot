import "../qq2008.css";
import { startLayoutMode } from "./layout-mode";

export function settleDoroLook(): void {
  startLayoutMode();
  try {
    if (localStorage.getItem("omb-doro-look") === "paper-1") {
      if (localStorage.getItem("omb-skin") === "paper") localStorage.removeItem("omb-skin");
      else if (!localStorage.getItem("omb-theme")) localStorage.setItem("omb-theme", "null");
      localStorage.removeItem("omb-doro-look");
    }
  } catch {}
}
