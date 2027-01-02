/** Signal zero delivers nothing. Only ESRCH proves the process no longer exists. */
export function processGone(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === "ESRCH"
  }
}
