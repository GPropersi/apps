import { boot, realEnv } from "./boot";
// Fonts are bundled (CSP default-src 'self'), imported by weight only (latin subset). A font file loads only when a
// scheme's font-family is actually used: Nunito by Confetti, Fraunces by Frosting headings.
import "@fontsource/nunito/latin-400.css";
import "@fontsource/nunito/latin-600.css";
import "@fontsource/nunito/latin-700.css";
import "@fontsource/nunito/latin-800.css";
import "@fontsource/fraunces/latin-700.css";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) {
  throw new Error("missing #root element");
}
boot(root, realEnv());
