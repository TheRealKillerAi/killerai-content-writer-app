// Health notes taken from official Australian guidance. The wording is written here, by people, from a source page that was read
// and checked (date in each entry); the AI never writes it. The app adds a note at the end of an article only when the topic matches.
// To add one: read the source page, paraphrase only what it says, record the date checked. Never add a note you haven't verified.
export type OfficialNote = { id: string; topic: RegExp; text: string; source: string; url: string; checked: string };

export const OFFICIAL_NOTES: OfficialNote[] = [
  {
    id: "periods",
    topic: /\b(period|periods|menstrual|menstruation)\b/i,
    text: "Healthdirect, a government-funded Australian health information service, advises seeing a doctor if your periods are heavier than usual, last more than 8 days, or come with severe pain that disrupts your daily activities.",
    source: "healthdirect: Menstruation",
    url: "https://www.healthdirect.gov.au/menstruation",
    checked: "2026-11-30",
  },
  {
    id: "incontinence",
    topic: /\b(incontinence|bladder leaks?|bladder control|leak[- ]?proof)\b/i,
    text: "Healthdirect advises seeing a doctor if you are having trouble controlling your bladder.",
    source: "healthdirect: Urinary incontinence",
    url: "https://www.healthdirect.gov.au/urinary-incontinence",
    checked: "2026-11-30",
  },
];

/** Every note whose topic words appear in the product title, article title or search phrase. */
export function officialNotesFor(topicText: string): OfficialNote[] {
  return OFFICIAL_NOTES.filter((n) => n.topic.test(topicText));
}

/** Adds the notes as the last paragraph (no heading), replacing the writer's own general-information note if it wrote one. Added after the fact check. */
export function addOfficialNote(md: string, topicText: string): string {
  const notes = officialNotesFor(topicText);
  if (!notes.length || notes.some((n) => md.includes(n.url))) return md;
  const paras = md.trimEnd().split(/\n{2,}/);
  const last = paras[paras.length - 1] ?? "";
  if (/general (information|advice)/i.test(last) && !/^#/.test(last) && !last.includes("{{PRODUCT_URL")) paras.pop();
  const sources = notes.map((n) => `[${n.source}](${n.url})`).join(", ");
  paras.push(`*This article is general information only and is not medical advice. ${notes.map((n) => n.text).join(" ")} Source${notes.length > 1 ? "s" : ""}: ${sources}*`);
  return paras.join("\n\n");
}
