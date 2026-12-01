/** "SAT 14 JUN" for a memoir's date, or '' when the stored date is not a real date. */
export function formatDayDate(createdAt: string): string {
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).replaceAll(',', '').toUpperCase()
}
