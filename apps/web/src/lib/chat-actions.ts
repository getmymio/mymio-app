export type ChatAction = {
  id:string;
  name:string;
  tags:string[];
  prompt:string;
  prompts?:Partial<Record<ChatActionLanguage,string>>;
  extra_prompt?:string;
  enabled:boolean;
};

export type ChatActionLanguage='en'|'pl'|'de'|'fr'|'it'|'sv'|'es';
export const CHAT_ACTION_LANGUAGES:Array<{id:ChatActionLanguage;name:string}>=[{id:'en',name:'English'},{id:'pl',name:'Polish'},{id:'de',name:'German'},{id:'fr',name:'French'},{id:'it',name:'Italian'},{id:'sv',name:'Swedish'},{id:'es',name:'Spanish'}];
export function chatActionLanguage(value:string|undefined):ChatActionLanguage{return CHAT_ACTION_LANGUAGES.some(language=>language.id===value)?value as ChatActionLanguage:'en';}
export function actionPromptForLanguage(action:ChatAction,language:ChatActionLanguage):{text:string;translated:boolean}{
  const translated=action.prompts?.[language];
  return {text:translated??action.prompt,translated:translated!==undefined};
}
export type ChatActionsState = {enabled:boolean;actions:ChatAction[]};
export type ChatActionMatch = {id:string;name:string;matched_tag:string|null;source:'tag'|'selected'};
export type ChatActionPreview = {action:ChatActionMatch|null;message:string;prompt:string|null;language?:ChatActionLanguage;prompt_language?:ChatActionLanguage|null};
export type ChatActionTrigger = {source_id:string;action_name:string;status:'pending'|'running'|'complete'|'failed'|'cancelled';reason:string|null;reply_id:string|null;can_retry:boolean};
export type ChatActionActivity = {counts:Record<ChatActionTrigger['status'],number>;items:ChatActionTrigger[]};

/** Saved patterns are literal; the backend applies an escaped, anchored match. */
export function parseActionTags(value:string):string[]{
  return value.split(/[\s,]+/u).map(tag=>tag.trim().normalize('NFC')).filter(Boolean);
}

export function actionFormIssue(action:ChatAction,tagText:string,others:ChatAction[]):string|null{
  if(!action.name.trim())return 'Give the action a name.';
  if(action.name.trim().length>60)return 'Keep the action name within 60 characters.';
  const tags=parseActionTags(tagText);
  if(!tags.length||tags.length>5)return 'Add between one and five tags.';
  if(tags.some(tag=>!/^\[[\p{L}\p{N}_-]{1,32}\]$/u.test(tag)&&!/^([#!])[\p{L}\p{N}_-]{1,32}$/u.test(tag)))return 'Use a literal bracket pattern such as [q], or start a command with # or !. Use 1-32 letters, numbers, underscores or hyphens inside the pattern.';
  const folded=tags.map(tag=>tag.toLowerCase());
  if(new Set(folded).size!==folded.length)return 'Use each tag only once.';
  const conflict=others.find(other=>other.id!==action.id&&other.tags.some(tag=>folded.includes(tag.normalize('NFC').toLowerCase())));
  if(conflict)return `A tag is already used by ${conflict.name}. Choose a different tag.`;
  if(!action.prompt.trim())return 'Write the instructions for this action.';
  if(action.prompt.trim().length>1200)return 'Keep the action instructions within 1,200 characters.';
  if(Object.values(action.prompts??{}).some(prompt=>!prompt.trim()||prompt.length>1200))return 'Each saved translation needs 1-1,200 characters. Write its instructions or choose Use default instructions.';
  if((action.extra_prompt??'').length>600)return 'Keep the additional instructions within 600 characters.';
  return null;
}
