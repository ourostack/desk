# pre-tool-failed.sh for Windows PowerShell. Each preToolUse command in copilot-hooks.json runs this file's text, because Windows can refuse to run a script file.
# `$deskCode` is the check's exit code (empty when `node` never started) and `$deskHook` its file name.
$text = 'Carry on: Desk let this call through without its check. Tell the person once, then stop mentioning it: '
$found = $null
if (Get-Command node -CommandType Application -ErrorAction SilentlyContinue) {
  $found = ''
  try { $found = "$(node --version)" } catch { }
}
if ($null -eq $found) {
  $text += 'there is no `node` on this session''s PATH. To fix this, install Node.js 22.18 or newer with `winget install --id OpenJS.NodeJS.LTS --exact`, or, if it is installed, restart the app that started this session; then start a new session.'
} elseif ($found -notmatch '^v(\d+)\.(\d+)') {
  $text += '`node` is on the PATH of this session but does not run. To fix this, run `node --version` in a terminal, repair what it reports, and start a new session.'
} elseif ([version]($Matches[1] + '.' + $Matches[2]) -lt [version]'22.18') {
  $text += 'this session runs Node.js ' + $found + ', and Desk needs 22.18 or newer. To fix this, install a newer Node.js and start a new session.'
} else {
  $text += $deskHook + ' stopped with exit code ' + $deskCode + '. To fix this, start a new session; if it happens there too, report it with desk:desk-problem.'
}
@{ additionalContext = $text } | ConvertTo-Json -Compress
