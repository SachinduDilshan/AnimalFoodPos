// Local calendar date as YYYY-MM-DD, the format <input type="date"> uses.
// Not toISOString(), which is UTC and gives yesterday until 5:30 AM in Sri Lanka.
export function todayLocalISO() {
  const now = new Date()
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${mm}-${dd}`
}
