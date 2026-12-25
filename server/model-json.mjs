// A literal line break in a JSON string is invalid even when the intended
// file content is unambiguous. Preserve CR/LF/TAB exactly, never guess syntax.
function normalize(str) {
  let fixed = '',
    start = 0,
    quoted = false,
    escaped = false
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (quoted && ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      continue
    }
    if (quoted && (ch === '\n' || ch === '\r' || ch === '\t')) {
      fixed += str.slice(start, i) + JSON.stringify(ch).slice(1, -1)
      start = i + 1
    }
  }
  return start ? fixed + str.slice(start) : str
}

export function parseModelJSON(response) {
  const text = response
    .trim()
    .replace(/^\x60{3}(?:json)?|\x60{3}$/gi, '')
    .trim()
  try {
    return JSON.parse(text)
  } catch (original) {
    const fixed = normalize(text)
    if (fixed === text) throw original
    return JSON.parse(fixed)
  }
}
