// Ouro AX's CLI kit, loaded when a command runs. The server imports several modules that are also commands, and loading
// the kit's TypeScript costs a process about 35 MB (Node starts its type stripper), so none of them imports it up front.
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const AX = "../lib/ouro-ui/registry/ouro/ax"

export const axCli = () => ({ ...require(`${AX}/ax-command.ts`), ...require(`${AX}/cli.ts`), ...axProblem() })
export const axProblem = () => require(`${AX}/problem.ts`)
