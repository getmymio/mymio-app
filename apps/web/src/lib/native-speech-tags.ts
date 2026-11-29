/** Exact documented OmniVoice vocalizations; emotions use recorded references. */
export const nativeSpeechTags=[
  ['laughter','Laughter'],['sigh','Sigh'],['confirmation-en','Confirmation · en'],
  ['question-en','Question · en'],['question-ah','Question · ah'],['question-oh','Question · oh'],
  ['question-ei','Question · ei'],['question-yi','Question · yi'],['surprise-ah','Surprise · ah'],
  ['surprise-oh','Surprise · oh'],['surprise-wa','Surprise · wa'],['surprise-yo','Surprise · yo'],
  ['dissatisfaction-hnn','Dissatisfaction · hnn'],
] as const;
export type NativeSpeechName=typeof nativeSpeechTags[number][0];
export function appendNativeSpeechTag(text:string,name:NativeSpeechName,maximum=5000):string{
  if(!nativeSpeechTags.some(([candidate])=>candidate===name))return text;
  const next=`${text}${text&&!/\s$/u.test(text)?' ':''}[${name}]`;
  return next.length<=maximum?next:text;
}
