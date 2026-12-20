/** Bracketed native sounds and pronunciation sequences must reach OmniVoice intact. */
const controls=/<\|phoneme_start\|>[\p{L}\p{M}012\u02c8\u02cc\u02d0. -]{1,120}<\|phoneme_end\|>|\[[^\[\]\r\n]{1,500}\]|(?<![A-Za-z])[A-ZÜV:]{1,9}[0-5](?![A-Za-z0-9])/gu;
const tokens=/(?:https?:\/\/|www\.)[^\s<>]+|[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}|\d+(?:[.,:]\d+)+/giu;
function tokenLength(token:string):number{
  return /^(?:https?:\/\/|www\.)/i.test(token)?token.replace(/[.,!?;:…。！？]+$/u,'').length:token.length;
}

export function maskSpeechControls(text:string):string{
  // Keep UTF-16 offsets identical so callers can slice the untouched source.
  return text.replace(controls,control=>'x'.repeat(control.length));
}

/** Protect punctuation inside lexical tokens as well as native speech controls. */
export function maskSpeechBoundaries(text:string):string{
  return maskSpeechControls(text).replace(tokens,token=>{const length=tokenLength(token);return 'x'.repeat(length)+token.slice(length);});
}

export function speechBoundary(text:string,preferred:number):number{
  for(const match of text.matchAll(controls)){
    const start=match.index!,end=start+match[0].length;
    if(preferred>start&&preferred<end)return start>0?start:end;
  }
  for(const match of text.matchAll(tokens)){
    const start=match.index!,end=start+tokenLength(match[0]);
    if(preferred>start&&preferred<end)return start>0?start:end;
  }
  return preferred;
}
