import { accessSync, constants, opendirSync, statSync } from "node:fs"

export const CANNOT_BE_OPENED = "cannot be opened"

/** What stops a program from working in `folder`, or null when nothing does or no folder is named. */
export function folderProblem(folder) {
  if (typeof folder !== "string") return null
  try {
    if (!statSync(folder).isDirectory()) return "is not a folder any more"
    accessSync(folder, constants.X_OK)
    // Windows ignores permissions in `accessSync`, and a macOS privacy block shows only when the folder is really opened.
    opendirSync(folder).closeSync()
    return null
  } catch (error) {
    // A folder that can be entered but not listed still works as a working folder.
    if (error.syscall === "opendir" && error.code === "EACCES") return null
    // ENOTDIR: a file stands where a folder on the way should be, so nothing is there to open.
    return error.code === "ENOENT" || error.code === "ENOTDIR" ? "is missing" : CANNOT_BE_OPENED
  }
}
