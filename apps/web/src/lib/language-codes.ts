/** Locale labels and common aliases refer to the same base model language. */
export function canonicalLanguageId(value?:string|null):string|null{
  if(!value)return null;
  if(!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(value))return value;
  const base=value.split('-',1)[0].toLowerCase();
  const aliases:Record<string,string>={eng:'en',pol:'pl',deu:'de',ger:'de',fra:'fr',fre:'fr',ita:'it',swe:'sv',spa:'es'};
  return aliases[base]??base;
}
