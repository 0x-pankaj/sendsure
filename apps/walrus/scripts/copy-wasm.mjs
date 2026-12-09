// Copies the Walrus client's WebAssembly next to the Worker code (src/vendor/), from the exact @mysten/walrus-wasm
// that @mysten/walrus resolves to, so the file always matches the JS that drives it. Run before a deploy.
import { copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const walrus = realpathSync(join(here, "../node_modules/@mysten/walrus"));
const wasm = join(dirname(walrus), "walrus-wasm/web/walrus_wasm_bg.wasm");
mkdirSync(join(here, "../src/vendor"), { recursive: true });
copyFileSync(wasm, join(here, "../src/vendor/walrus_wasm_bg.wasm"));
console.log("src/vendor/walrus_wasm_bg.wasm <-", wasm.split("node_modules/").pop());
