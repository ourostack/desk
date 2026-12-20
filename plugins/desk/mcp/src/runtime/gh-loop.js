// Desk's scheduled `gh` reads say who they are. Workspace publication re-reads a pull request and its checks every 5 to 10 s
// and reads the base branch's rules once per publication; settlement re-lists the open publication pull requests on every
// pass. A `gh` wrapper on PATH that refuses an agent's repeated identical reads (polling) would otherwise refuse these too and
// stall the publication backlog. So each `gh` these loops start carries DESK_GH_LOOP=<loop>, which such a wrapper can treat as
// a declared loop. Only that child gets it, never Desk's own environment, so the agents and commands Desk starts don't
// inherit it. It names the caller and grants nothing: any process can set an environment variable, so a wrapper that honors
// it trusts the declaration, as it would any loop marker, and keeps its other limits such as a quota floor.
export const GH_LOOP_VARIABLE = "DESK_GH_LOOP"

/** `env` for one `gh` child started by the Desk loop named `loop`. */
export const ghLoopEnv = (env, loop) => ({ ...env, [GH_LOOP_VARIABLE]: loop })
