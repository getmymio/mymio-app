export const PRIORITY_MODEL_LANGUAGES=['English','Polish','German','French','Italian','Swedish','Spanish'];

/** Keep model summaries compact while the full index stays available in the language hub. */
export function modelLanguageSummary(languages:readonly string[],selected?:string){
  const names=[...new Set(languages.filter(Boolean))];
  const priority=PRIORITY_MODEL_LANGUAGES.filter(name=>names.includes(name));
  const shown=[...new Set([...priority,...(selected&&names.includes(selected)?[selected]:[])])];
  if(!shown.length)shown.push(...names.slice(0,7));
  return names.length>shown.length?`${shown.join(' · ')} · ${names.length} supported languages`:names.join(' · ')||'Language not indexed';
}
