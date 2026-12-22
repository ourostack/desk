// Ouro AX's CLI kit, loaded when a command runs or an error line is written. The server imports several modules that are
// also commands, and loading the kit's TypeScript costs a process about 35 MB (Node starts its type stripper), so none of
// them imports it up front.
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)

export const axCli = () => require("./ax-kit.mjs")
