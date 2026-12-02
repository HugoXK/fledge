// GitHub reads workflow commands out of the job log: a line that starts with
// `::name::` is an annotation, not text. `%`, CR and LF inside the message are
// escaped so a reason that carries a response body cannot close the command and
// start a second one (#1489).

export function escapeCommandData(text) {
  // `%` first: an escaped `%0A` in the input must not be read as the escape.
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

export function warningLine(text) {
  return `::warning::${escapeCommandData(text)}`
}
