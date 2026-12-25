module.exports = function filterMessage(days) {
  return days >= 90 ? "Replace filter" : "Filter OK"
}
