// Credential-shaped values: the factory's own copy of Desk's
// `isCredentialLike` rules (`src/desk/naming.js`), because `src/factory/**`
// imports only `node:` built-ins and other `src/factory/` files. A parity
// test runs Desk's case table through both.
//
// A value is credential-like when it starts with a known token prefix
// (`ghp_`, `gho_`, `ghs_`, `ghu_`, `ghr_`, `github_pat_`, `sk-`, any case),
// or when, split on every non-alphanumeric character and case-folded, with
// and without a trailing file extension, it holds:
//   - a secret run: a word of 16 or more characters that is pure hex or mixes
//     letters and digits;
//   - a password value: `pw`, `pwd` or `passwd` followed by another word; or
//   - an IPv4-looking run: four consecutive numeric words of at most 255.

const TOKEN_PREFIX = /^(ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|sk-)/iu
const PASSWORD_PREFIX_WORDS = new Set(["pw", "pwd", "passwd"])
const EXTENSION = /\.[A-Za-z0-9]{1,10}$/u

function secretRun(word) {
  if (word.length < 16) return false
  if (/^[0-9a-f]+$/u.test(word)) return true
  return /[0-9]/u.test(word) && /[a-z]/u.test(word)
}

const isOctet = (word) => /^\d{1,3}$/u.test(word) && Number(word) <= 255

function ipv4Run(words) {
  for (let index = 0; index + 4 <= words.length; index += 1) {
    if (words.slice(index, index + 4).every(isOctet)) return true
  }
  return false
}

function credentialWords(words) {
  if (words.some(secretRun)) return true
  for (let index = 0; index + 1 < words.length; index += 1) {
    if (PASSWORD_PREFIX_WORDS.has(words[index])) return true
  }
  return ipv4Run(words)
}

/** `isCredentialLike(value) -> boolean`; a non-string is never credential-like. */
export function isCredentialLike(value) {
  if (typeof value !== "string") return false
  if (TOKEN_PREFIX.test(value)) return true
  return [value, value.replace(EXTENSION, "")].some((candidate) => credentialWords(candidate.toLowerCase().split(/[^a-z0-9]+/u).filter((word) => word !== "")))
}

// In prose a leading clock starts a new numeric run. Keep checking the whole
// report for wrapped addresses, password values and tokens after the clock.
const LEADING_CLOCK = /^\s*(?:[-*+\u2022]\s+)?(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b(?!:\d)/u
const WRAPPED_ADDRESS = /(?:\d{1,3}\.[ \t]*){3}$/u

export function credentialShapeInText(text) {
  let passwordLine
  let addressLine
  let octets = 0
  const lines = text.split(/\r\n?|\n/u)
  for (const [index, line] of lines.entries()) {
    const number = index + 1
    // After three dotted octets the apparent clock can be the last octet and port.
    if (LEADING_CLOCK.test(line) && !(octets === 3 && WRAPPED_ADDRESS.test(lines[index - 1]))) octets = 0
    if (line.split(/\s+/u).some((part) => TOKEN_PREFIX.test(part))) return { category: "key", line: number }
    for (const word of line.toLowerCase().match(/[a-z0-9]+/gu) ?? []) {
      if (passwordLine) return { category: "password", line: passwordLine }
      if (PASSWORD_PREFIX_WORDS.has(word)) passwordLine = number
      if (secretRun(word)) return { category: "key", line: number }
      if (!isOctet(word)) {
        octets = 0
        continue
      }
      if (octets === 0) addressLine = number
      octets += 1
      if (octets === 4) return { category: "address", line: addressLine }
    }
  }
  return null
}
