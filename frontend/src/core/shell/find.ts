/** Whether every word of `query` is in one of `texts`: "house temp" finds
 * electrical.batteries.house.temperature. An empty query matches all. */
export function findsAll(query: string, texts: readonly (string | undefined)[]): boolean {
  const all = texts.filter(Boolean).join(" ").toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => all.includes(w));
}
