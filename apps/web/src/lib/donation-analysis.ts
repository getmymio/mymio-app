export type AnalysisLanguage = 'auto'|'en'|'pl'|'de'|'fr'|'it'|'sv'|'es';
export type ReadingMode = 'preserve'|'speak'|'skip';
type ReactionReadingMode = ReadingMode|'reaction';
export type PronunciationBank={id:string;name:string;language:Exclude<AnalysisLanguage,'auto'>;enabled:boolean;entries:Array<{find:string;replace:string}>};
export type AnalysisSettings = {
  enabled:boolean; language:AnalysisLanguage; repair_diacritics:boolean; repair_spaces:boolean;
  express_reactions?:boolean;
  model_id:string; timeout_seconds:number; punctuation_mode:'pause'|'speak'|'skip';
  symbol_mode:ReadingMode; emoji_mode:ReactionReadingMode; emoticon_mode:ReactionReadingMode; seven_tv_mode:ReadingMode;
  seven_tv_pronunciations:Record<string,string>; replacements:Array<{find:string;replace:string}>;
  pronunciation_banks?:PronunciationBank[];currency_mode?:'preserve'|'speak';time_mode?:'preserve'|'speak';
};
export type AnalysisModel = {id:string;name:string;ready:boolean;downloadable:boolean;parameter_size?:string;size_bytes?:number;language_codes:string[]};
export type AnalysisStatus = {runtime_available:boolean;repair_available:boolean;model_id:string|null;models:AnalysisModel[];message?:string|null;model_selection?:'manual'|'default';requested_model_id?:string|null;selected_model_id?:string|null;model_selection_reason?:string};
export type AnalysisEmote = {id:string;name:string;url:string;static_url:string|null;animated:boolean};
export type AnalysisPreview = {
  version:1; original_text:string; repaired_text:string; spoken_text:string;
  changes:Array<{kind:string;before:string;after:string}>; warnings:string[];
  repair:{requested:boolean;available:boolean;applied:boolean;model_id:string|null;reason:string|null};
  emotes:AnalysisEmote[];
};
export type SevenTvSnapshot = {source:string|null;set_id?:string|null;set_name?:string|null;updated_at:string|null;emotes:AnalysisEmote[];count:number;sets?:Array<{id?:string;name?:string}>;limits?:unknown};
export type RecentAnalysis = {id:string;user:string;created_at:string;status:string;original_text:string;analysis:AnalysisPreview};
export const analysisLanguages:Array<{id:AnalysisLanguage;name:string}>=[
  {id:'auto',name:'Automatic / stream language'},{id:'en',name:'English'},{id:'pl',name:'Polish'},
  {id:'de',name:'German'},{id:'fr',name:'French'},{id:'it',name:'Italian'},{id:'sv',name:'Swedish'},{id:'es',name:'Spanish'},
];
export const AUTO_REPAIR_MODEL='auto';
export const AUTO_REPAIR_LABEL='Automatic for the selected language';
export const REACTION_READING_CHOICES=[['reaction','Reaction sounds'],['skip','Quiet']] as const;
export const SEVEN_TV_READING_CHOICES=[['preserve','Keep emote codes'],['speak','Read emote descriptions'],['skip','Mute all 7TV emotes']] as const;
export const REACTION_SOUND_HELP='Clear reactions such as 😂 can become vocal sounds. Emoji and text faces stay in the displayed donation. Turn this off to mute automatic reactions in donations and new persona replies. Inserted sound tags still play.';
export const OPTIONAL_READING_HELP='Turn on text cleanup to apply wording repairs, punctuation preferences, symbol preferences and custom pronunciations. Reaction sounds and the 7TV mute still work with cleanup off.';
export const reactionReadingMode=(mode:string):'reaction'|'skip'=>mode==='skip'?'skip':'reaction';
export const reactionReadingSettings=(value:AnalysisSettings):AnalysisSettings=>({...value,express_reactions:value.express_reactions??true,
  emoji_mode:reactionReadingMode(value.emoji_mode),emoticon_mode:reactionReadingMode(value.emoticon_mode)});
export const defaultAnalysis:AnalysisSettings={enabled:false,language:'auto',repair_diacritics:false,repair_spaces:false,
  express_reactions:true,
  model_id:AUTO_REPAIR_MODEL,timeout_seconds:8,punctuation_mode:'pause',symbol_mode:'preserve',emoji_mode:'reaction',
  emoticon_mode:'reaction',seven_tv_mode:'preserve',seven_tv_pronunciations:{},replacements:[],pronunciation_banks:[],currency_mode:'preserve',time_mode:'preserve'};
const comparable=(value:unknown):string=>Array.isArray(value)?`[${value.map(comparable).join(',')}]`:value&&typeof value==='object'?`{${Object.entries(value).sort(([left],[right])=>left.localeCompare(right)).map(([key,item])=>`${JSON.stringify(key)}:${comparable(item)}`).join(',')}}`:JSON.stringify(value)??'';
const normalizedReading=(value:unknown)=>value&&typeof value==='object'&&Array.isArray((value as AnalysisSettings).replacements)?{...reactionReadingSettings(value as AnalysisSettings),currency_mode:(value as AnalysisSettings).currency_mode??'preserve',time_mode:(value as AnalysisSettings).time_mode??'preserve',pronunciation_banks:(value as AnalysisSettings).pronunciation_banks??[]}:value;
export const sameAnalysis=(left:unknown,right:unknown)=>comparable(normalizedReading(left))===comparable(normalizedReading(right));
export function analysisProblem(value:AnalysisSettings):string|null{
  if(!validPronunciationOptions(value))return 'Choose valid currency/time reading modes and pronunciation dictionaries for one of the seven supported languages.';
  if(value.express_reactions!==undefined&&typeof value.express_reactions!=='boolean')return 'Choose whether reactions should be expressed as sounds.';
  if(!Number.isInteger(value.timeout_seconds)||value.timeout_seconds<2||value.timeout_seconds>20)return 'Set the repair time limit from 2 to 20 seconds.';
  if(value.replacements.length>100)return 'Keep at most 100 pronunciation rules.';
  if(value.replacements.some(rule=>!rule.find.trim()||rule.find.length>100||rule.replace.length>200))return 'Give every pronunciation rule text to find (up to 100 characters) and a spoken replacement up to 200 characters.';
  if(new Set(value.replacements.map(rule=>rule.find)).size!==value.replacements.length)return 'Use each pronunciation phrase only once.';
  const banks=value.pronunciation_banks??[];
  if(banks.length>20||banks.reduce((sum,bank)=>sum+bank.entries.length,0)>500)return 'Keep at most 20 pronunciation dictionaries and 500 entries in total.';
  if(new Set(banks.map(bank=>bank.id)).size!==banks.length)return 'Give every pronunciation dictionary its own ID.';
  for(const bank of banks){
    if(!bank.name.trim()||bank.name.length>80)return 'Give every pronunciation dictionary a name of up to 80 characters.';
    if(bank.entries.length>100||bank.entries.some(rule=>!rule.find.trim()||rule.find.length>100||rule.replace.length>200))return 'Use at most 100 entries per dictionary, with a written phrase and a spoken replacement.';
    if(new Set(bank.entries.map(rule=>rule.find)).size!==bank.entries.length)return 'Use each written phrase once inside a dictionary.';
  }
  const codes=Object.entries(value.seven_tv_pronunciations);
  if(codes.length>100||codes.some(([code,spoken])=>!code.trim()||code.length>100||/\s/u.test(code)||!spoken.trim()||spoken.length>120))return 'Give each 7TV pronunciation a code without spaces and a spoken phrase up to 120 characters.';
  return null;
}
function validPronunciationOptions(value:AnalysisSettings):boolean{
  if(value.currency_mode!==undefined&&!['preserve','speak'].includes(value.currency_mode)||value.time_mode!==undefined&&!['preserve','speak'].includes(value.time_mode))return false;
  return value.pronunciation_banks===undefined||Array.isArray(value.pronunciation_banks)&&value.pronunciation_banks.every(bank=>bank&&typeof bank.id==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(bank.id)&&typeof bank.name==='string'&&typeof bank.enabled==='boolean'&&analysisLanguages.some(language=>language.id!=='auto'&&language.id===bank.language)&&Array.isArray(bank.entries)&&bank.entries.every(rule=>rule&&typeof rule.find==='string'&&typeof rule.replace==='string'));
}
export function validAnalysis(value:unknown):value is AnalysisSettings{
  if(!value||typeof value!=='object')return false;
  const v=value as AnalysisSettings;
  if(!validPronunciationOptions(v))return false;
  return ['enabled','repair_diacritics','repair_spaces'].every(key=>typeof (v as unknown as Record<string,unknown>)[key]==='boolean')
    &&(v.express_reactions===undefined||typeof v.express_reactions==='boolean')
    &&analysisLanguages.some(item=>item.id===v.language)&&typeof v.model_id==='string'&&v.model_id.length<=150
    &&typeof v.timeout_seconds==='number'&&['pause','speak','skip'].includes(v.punctuation_mode)
    &&[v.symbol_mode,v.seven_tv_mode].every(mode=>['preserve','speak','skip'].includes(mode))
    &&[v.emoji_mode,v.emoticon_mode].every(mode=>['reaction','preserve','speak','skip'].includes(mode))
    &&Array.isArray(v.replacements)&&v.replacements.length<=100&&v.replacements.every(row=>row&&typeof row.find==='string'&&typeof row.replace==='string')
    &&Boolean(v.seven_tv_pronunciations)&&typeof v.seven_tv_pronunciations==='object'&&!Array.isArray(v.seven_tv_pronunciations)
    &&Object.entries(v.seven_tv_pronunciations).length<=100&&Object.values(v.seven_tv_pronunciations).every(item=>typeof item==='string');
}

export const POLISH_EXPRESSIVE_MODEL='bielik-1.5b-v3-q4';
export type ExpressiveModelAvailability={id:string;name?:string;language_codes?:readonly string[];ready?:boolean;status?:string};
export function readyPolishExpressiveModel(models:readonly ExpressiveModelAvailability[]=[]):ExpressiveModelAvailability|undefined{
  return models.find(model=>model.id===POLISH_EXPRESSIVE_MODEL&&(model.ready===true||model.status==='ready')&&model.language_codes?.includes('pl'));
}
export function expressiveAnalysis(value:AnalysisSettings,models:readonly ExpressiveModelAvailability[]=[]):AnalysisSettings{
  const selected=value.language==='pl'?readyPolishExpressiveModel(models):undefined;
  return {...value,enabled:true,repair_diacritics:true,repair_spaces:true,express_reactions:true,emoji_mode:'reaction',emoticon_mode:'reaction',
    model_id:selected?.id??value.model_id};
}
