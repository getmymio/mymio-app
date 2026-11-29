export type SevenTvEmote = {id:string;name:string;url:string;static_url:string|null;animated:boolean};
export type EmotePart = {text:string;start:number;emote?:SevenTvEmote};
const identity=/^(?:[a-f0-9]{24}|[0-7][0-9a-hjkmnp-tv-z]{25})$/i;
const filename=/^[1-4]x(?:_static)?\.(?:webp|avif|png|gif)$/;
const literal=/https?:\/\/\S+|www\.\S+|@[\p{L}\p{N}\p{M}_]+|\[[^\[\]\r\n]*\]/giu;

export function safeEmoteImage(value:unknown,id?:string):string|null{
  if(typeof value!=='string'||value.length>250||/[\\\s%]/u.test(value))return null;
  try{
    const parsed=new URL(value.startsWith('//')?`https:${value}`:value),parts=parsed.pathname.split('/');
    if(parsed.protocol!=='https:'||!['cdn.7tv.app','cdn.7tv.io'].includes(parsed.host)||parsed.username||parsed.password||parsed.search||parsed.hash||parts.length!==4||parts[1]!=='emote'||!identity.test(parts[2])||!filename.test(parts[3])||(id!==undefined&&parts[2]!==id))return null;
    return parsed.href;
  }catch{return null;}
}

function safeEmotes(values:SevenTvEmote[]){
  return values.slice(0,1000).filter(item=>item&&typeof item.id==='string'&&identity.test(item.id)&&typeof item.name==='string'&&item.name.length>0&&item.name.length<=100&&!/[\s\u0000-\u001f\u007f-\u009f]/u.test(item.name)&&safeEmoteImage(item.url,item.id));
}

const cached=new WeakMap<SevenTvEmote[],{available:Map<string,SevenTvEmote>;pattern:RegExp|null}>();
function matcher(emotes:SevenTvEmote[]){
  const previous=cached.get(emotes);if(previous)return previous;
  const available=new Map(safeEmotes(emotes).map(item=>[item.name,item]));
  const names=[...available.keys()].sort((left,right)=>right.length-left.length||left.localeCompare(right));
  const escaped=names.map(name=>name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
  const value={available,pattern:names.length?new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_])(?:${escaped.join('|')})(?![\\p{L}\\p{N}\\p{M}_])`,'gu'):null};
  cached.set(emotes,value);return value;
}

export function tokenizeEmotes(text:string,emotes:SevenTvEmote[]=[]):EmotePart[]{
  const {available,pattern}=matcher(emotes);
  if(!pattern||!text)return [{text,start:0}];
  const protectedSpans=text.matchAll(literal);
  let protectedSpan=protectedSpans.next().value;
  const parts:EmotePart[]=[];let cursor=0;
  for(const match of text.matchAll(pattern)){
    const at=match.index!,end=at+match[0].length;
    while(protectedSpan&&protectedSpan.index!+protectedSpan[0].length<=at)protectedSpan=protectedSpans.next().value;
    if(protectedSpan&&end>protectedSpan.index!)continue;
    if(at>cursor)parts.push({text:text.slice(cursor,at),start:cursor});
    parts.push({text:match[0],start:at,emote:available.get(match[0])});cursor=end;
  }
  if(cursor<text.length)parts.push({text:text.slice(cursor),start:cursor});
  return parts.length?parts:[{text,start:0}];
}
