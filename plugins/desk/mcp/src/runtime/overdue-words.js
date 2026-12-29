// On its own because the status answer is ready before the push engine that overdue-saves.js needs has loaded.

function ageWords(minutes) {
  if (minutes < 2) return minutes < 1 ? "less than a minute" : "1 minute"
  if (minutes < 120) return `${minutes} minutes`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours} hours` : `${Math.floor(hours / 24)} days`
}

/** One sentence for a reply or a status note. */
export function overdueWords(overdue) {
  return overdue.unknown
    ? "Desk hasn't been able to check whether every save on this machine older than 30 minutes reached the remote, so don't call them pushed."
    : `The oldest save still only on this machine is ${ageWords(overdue.age_minutes)} old (saved ${overdue.saved_at.slice(0, 16)}Z), so nobody elsewhere can see that change yet.`
}
