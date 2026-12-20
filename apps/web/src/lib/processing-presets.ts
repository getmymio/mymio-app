import type {Appearance} from './api';
import {AUTO_REPAIR_LABEL,AUTO_REPAIR_MODEL,reactionReadingSettings} from './donation-analysis';
import type {SandboxInput,SandboxReview,SandboxExpression,SandboxSpeech} from './speech-sandbox';
import {copySandbox,normalizedSandbox} from './speech-sandbox';
import {withoutFishMood} from './speech-expression';

export type ProcessingSettings={
  language:SandboxInput['language'];profile_id:string|null;routing:boolean;
  analysis:SandboxInput['analysis'];filters:SandboxInput['filters'];review:SandboxReview;
  expression:SandboxExpression;speech:SandboxSpeech;appearance:Appearance;mapped_appearance:boolean;display_seconds:number;
  queue?:{cooldown_seconds:number|null;max_pending:number|null};
};
export type ProcessingPreset={id:string;name:string;description:string;builtin:boolean;settings:ProcessingSettings;issues:Array<{code:string;message:string}>;created_at?:string;updated_at?:string};
export type ProcessingPresets={presets:ProcessingPreset[];current:ProcessingSettings;active:{id:string;name:string;modified:boolean}|null};

/** Deliberate projection: test content, persona, prompts and reply actions never enter a preset. */
export function captureProcessing(input:SandboxInput,appearance:Appearance,mapped_appearance:boolean,display_seconds:number,queue?:ProcessingSettings['queue']):ProcessingSettings{
  const draft=normalizedSandbox(input);
  return copySandbox({language:draft.language,profile_id:draft.profile_id,routing:draft.routing,
    analysis:draft.analysis,filters:draft.filters,review:draft.review,expression:withoutFishMood(draft.expression),speech:withoutFishMood(draft.speech),
    appearance,mapped_appearance,display_seconds,...(queue?{queue}:{})});
}

/** Loading processing preferences cannot replace a test message or AI personality. */
export function loadProcessing(input:SandboxInput,settings:ProcessingSettings):SandboxInput{
  return {...input,...copySandbox({language:settings.language,profile_id:settings.profile_id??input.profile_id,routing:settings.routing,
    analysis:settings.analysis,filters:settings.filters,review:settings.review,expression:{...withoutFishMood(settings.expression),render_grouping:settings.expression.render_grouping??'fluent'},speech:{...withoutFishMood(settings.speech),mood:input.speech.mood,mood_intensity:input.speech.mood_intensity}})};
}

function canonical(value:unknown):string{
  if(Array.isArray(value))return `[${value.map(canonical).join(',')}]`;
  if(value&&typeof value==='object')return `{${Object.entries(value).sort(([left],[right])=>left.localeCompare(right)).map(([key,item])=>`${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value)??'';
}
export function sameProcessing(left:ProcessingSettings|undefined,right:ProcessingSettings|undefined):boolean{
  if(!left||!right)return false;
  const normalized=(value:ProcessingSettings)=>({...value,analysis:reactionReadingSettings(value.analysis),expression:{...withoutFishMood(value.expression),render_grouping:value.expression.render_grouping??'fluent'},speech:withoutFishMood(value.speech)});
  return canonical(normalized(left))===canonical(normalized(right.profile_id===null?{...right,profile_id:left.profile_id}:right));
}

const languageNames:Record<string,string>={auto:'Voice language',en:'English',pl:'Polish',de:'German',fr:'French',it:'Italian',sv:'Swedish',es:'Spanish'};
export type ProcessingNames={profiles?:readonly{id:string;name:string}[];models?:readonly{id:string;name:string}[]};
export function processingSummary(value:ProcessingSettings,names?:ProcessingNames):string[]{
  const analysis=reactionReadingSettings(value.analysis);
  const cleanup=[value.analysis.repair_diacritics?'language characters':'',value.analysis.repair_spaces?'missing spaces':''].filter(Boolean);
  const filters=value.filters.filtering_enabled!==false;
  const model=(id:string)=>id===AUTO_REPAIR_MODEL?AUTO_REPAIR_LABEL:names?.models?.find(item=>item.id===id)?.name??id;
  const voice=value.profile_id?names?.profiles?.find(item=>item.id===value.profile_id)?.name??value.profile_id:'current stream voice';
  return [
    `${languageNames[value.language]??value.language} · Voice: ${voice}`,
    analysis.enabled?`Cleanup: ${cleanup.length?cleanup.join(' + '):'reading rules'}`:'Text cleanup off',
    ...(value.analysis.enabled&&cleanup.length?[`Repair model: ${model(value.analysis.model_id)}`]:[]),
    analysis.express_reactions?`Reaction sounds · emoji: ${reactionLabel(analysis.emoji_mode)} · text faces: ${reactionLabel(analysis.emoticon_mode)}`:'Reaction sounds off',
    `Symbols: ${readingLabel(analysis.symbol_mode)} · other 7TV emotes: ${readingLabel(analysis.seven_tv_mode)}`,
    filters?`Blocked words: ${value.filters.filter_mode==='reject'?'hold back the message':'remove matched text'}; characters: ${optionLabel(value.filters.special_char_mode??'allow_all')}`:'Word and character filters off',
    `Review: ${optionLabel(value.review.mode)}; speech: ${value.speech.mode==='natural'?'natural recording':'phrase-by-phrase styles'}; quality: ${optionLabel(value.speech.quality)}`,
    ...(value.review.mode==='llm'?[`Review model: ${value.review.model_id?model(value.review.model_id):'current review model'}`]:[]),
    ...(value.speech.mode==='automatic'&&value.expression.enabled?[`Style model: ${value.expression.model_selection==='auto'?'automatic for the selected language':model(value.expression.model_id)}`]:[]),
    ...(value.speech.mode==='automatic'?[`Automatic phrasing: ${value.expression.render_grouping==='fluent'?'fluent · group matching voice and speed':'separate · retain every analysis pause'}`]:[]),
    `Overlay ${value.mapped_appearance?'uses voice rules':'uses preset design'} · ${value.display_seconds}s display`,
    `Queue: ${value.queue?.cooldown_seconds==null?'keep current spacing':`${value.queue.cooldown_seconds}s between alerts`}; ${value.queue?.max_pending==null?'keep current capacity':`up to ${value.queue.max_pending} waiting alerts`}`,
  ];
}

const readableOptions:Record<string,string>={auto:'Automatic',off:'Off',manual:'Human approval / manual choice',llm:'Local AI review',profile:'Saved voice settings',fast:'Fast · 16 steps',balanced:'Balanced · 32 steps',natural:'Natural recording',automatic:'Phrase-by-phrase styles',allow_all:'Allow all characters',block_list:'Block listed symbols',allow_list:'Allow only listed symbols',scrub:'Remove matched text',reject:'Reject the message',preserve:'Keep as written',speak:'Read aloud',skip:'Do not read',pause:'Use as pauses',system:'Follow device preference',reduced:'Reduced motion',full:'Full motion',none:'None',words:'Word reveal',typewriter:'Typewriter',matrix:'Glitch matrix',neon:'Neon glow',comic:'Comic bounce',kinetic:'Kinetic reveal',bars:'Voice bars',circle:'Pulsing circle',waveform:'Frequency spectrum',avatar:'Reactive avatar',sans:'Sans serif',serif:'Serif',mono:'Monospace'};
export const optionLabel=(value:string)=>value==='fluent'?'Fluent phrasing · group matching voice and speed':value==='precise'?'Separate phrasing · retain every analysis pause':readableOptions[value]??value;
const readingLabel=(value:string)=>optionLabel(value).toLowerCase();
const reactionLabel=(value:string)=>value==='reaction'?'use vocal cues':'quiet';
const fieldLabels:Record<string,string>={language:'Language',profile_id:'Voice profile',routing:'Voice-rule routing',enabled:'Enabled',repair_diacritics:'Restore missing language characters',repair_spaces:'Restore missing spaces',express_reactions:'Express reactions with supported sounds',model_id:'Model',timeout_seconds:'Time limit (seconds)',punctuation_mode:'Punctuation',symbol_mode:'Symbols',emoji_mode:'Emoji',emoticon_mode:'Typed emoticons',seven_tv_mode:'7TV emotes',seven_tv_pronunciations:'7TV pronunciations',replacements:'Pronunciation replacements',find:'Find',replace:'Say instead',filtering_enabled:'Word and character filtering',patterns:'Regular-expression filters',banned_words:'Blocked words and phrases',filter_mode:'Matched-message handling',special_char_mode:'Special-character rule',special_characters:'Listed special characters',rules:'Voice mapping rules',min_amount:'Minimum donation amount',command:'Leading command',tier:'Viewer tier',appearance_id:'Overlay design',default_profile_id:'Default voice',appearances:'Saved overlay designs',default_appearance_id:'Default overlay design',name:'Name',id:'Design ID',mode:'Mode',model_selection:'Model selection',donation_language:'Fallback style-analysis language',max_segments:'Maximum phrase groups',quality:'Quality',speed:'Speaking speed',generation:'Custom OmniVoice settings',num_step:'Generation steps',seed:'Random seed',denoise:'Cleaner speech conditioning',guidance_scale:'Guidance strength',t_shift:'Noise schedule shift',position_temperature:'Position randomness',class_temperature:'Token randomness',layer_penalty_factor:'Codebook layer penalty',preprocess_prompt:'Prepare reference audio and transcript',postprocess_output:'Remove long generated silences',pad_duration:'Silence padding per side (seconds)',fade_duration:'Fade per side (seconds)',audio_chunk_duration:'Long-text chunk target (seconds)',audio_chunk_threshold:'Start splitting after (seconds)',normalize_text:'Read numbers as words',language_id:'Native language override',instruct:'Matching speaker attributes',duration:'Fixed output duration (seconds)',avatar:'Avatar',visualizer:'Visualizer',typography:'Typography',accent:'Accent color',width:'Width (pixels)',height:'Height (pixels)',align:'Text alignment',font_size:'Font size',custom_assets:'Custom avatar images',position_x:'Horizontal position (%)',position_y:'Vertical position (%)',background_color:'Background color',background_opacity:'Background opacity',font_family:'Font family',motion:'Motion preference',enter_animation:'Entry animation',exit_animation:'Exit animation',text_animation:'Message animation',enter_ms:'Entry duration (milliseconds)',exit_ms:'Exit duration (milliseconds)',mapped_appearance:'Use rule-selected overlay',display_seconds:'Display duration (seconds)',cooldown_seconds:'Gap between alerts (seconds)',max_pending:'Maximum waiting alerts'};
Object.assign(fieldLabels,{pronunciation_banks:'Pronunciation dictionaries',entries:'Dictionary entries',currency_mode:'Currency reading',time_mode:'Clock reading'});
Object.assign(fieldLabels,{background_style:'Background style',background_asset:'Background image',background_fit:'Background image fit',background_image_opacity:'Background image opacity',border_style:'Border style',border_radius:'Corner roundness'});
export type ProcessingOptionSection={title:string;rows:Array<{label:string;value:string}>};
/** Recurses through complete stored values; future fields remain visible instead of disappearing from summaries. */
export function processingOptionSections(value:ProcessingSettings,names?:ProcessingNames):ProcessingOptionSection[]{
  const enumKeys=new Set(['language','model_selection','donation_language','mode','quality','punctuation_mode','symbol_mode','emoji_mode','emoticon_mode','seven_tv_mode','filter_mode','special_char_mode','visualizer','typography','align','font_family','motion','enter_animation','exit_animation','text_animation']);
  enumKeys.add('render_grouping');
  enumKeys.add('currency_mode');enumKeys.add('time_mode');
  const rows=(record:unknown,prefix=''):ProcessingOptionSection['rows']=>{
    if(!record||typeof record!=='object')return [{label:prefix,value:record==null?'Use saved voice / current setting':String(record)}];
    return Object.entries(record).flatMap(([key,item])=>{
      const label=[prefix,key==='render_grouping'?'Automatic phrasing':fieldLabels[key]??key.replaceAll('_',' ')].filter(Boolean).join(' · ');
      if(key==='custom_assets'&&Array.isArray(item))return [{label,value:`${item.length} image${item.length===1?'':'s'}`}];
      if(key==='background_asset'||key==='sticker_asset')return [{label,value:typeof item==='string'?(item.startsWith('data:image/gif;')?'Animated GIF':'Image'):'None'}];
      if(key==='seven_tv_pronunciations'&&item&&typeof item==='object')return Object.keys(item).length?Object.entries(item).map(([code,spoken])=>({label:`${label} · ${code}`,value:String(spoken)})):[{label,value:'None'}];
      if(Array.isArray(item))return item.length?item.flatMap((entry,index)=>typeof entry==='object'?rows(entry,`${label} ${index+1}`):[{label:`${label} ${index+1}`,value:String(entry)}]):[{label,value:'None'}];
      if(item&&typeof item==='object')return rows(item,label);
      let text=item==null?'Keep current / automatic':typeof item==='boolean'?item?'On':'Off':typeof item==='string'&&enumKeys.has(key)?optionLabel(item):String(item);
      if((key==='profile_id'||key==='default_profile_id')&&typeof item==='string')text=names?.profiles?.find(row=>row.id===item)?.name??item;
      if(key==='model_id'&&typeof item==='string')text=item===AUTO_REPAIR_MODEL?AUTO_REPAIR_LABEL:names?.models?.find(row=>row.id===item)?.name??item;
      if((key==='language'||key==='donation_language')&&typeof item==='string')text=languageNames[item]??item;
      if(key==='generation'&&item===null)text='Use saved voice generation settings';
      if((key==='emoji_mode'||key==='emoticon_mode')&&typeof item==='string')text=item==='reaction'?'Reaction sounds':'Quiet';
      return [{label,value:text||'None'}];
    });
  };
  return [
    {title:'Voice and language',rows:rows({language:value.language,profile_id:value.profile_id,routing:value.routing,default_profile_id:value.filters.default_profile_id,rules:value.filters.rules})},
    {title:'Text cleanup and reading',rows:rows(reactionReadingSettings(value.analysis))},
    {title:'Words and special characters',rows:rows(Object.fromEntries(Object.entries(value.filters).filter(([key])=>!['rules','default_profile_id','appearances','default_appearance_id'].includes(key))))},
    {title:'Review and speaking styles',rows:[...rows(value.review,'Review'),...rows({...withoutFishMood(value.expression),render_grouping:value.expression.render_grouping??'fluent'},'Style analysis')]},
    {title:'Speech generation',rows:rows(withoutFishMood(value.speech))},
    {title:'Overlay and saved designs',rows:[...rows({mapped_appearance:value.mapped_appearance}),...rows(value.appearance,'Main design'),...rows({default_appearance_id:value.filters.default_appearance_id,appearances:value.filters.appearances??[]})]},
    {title:'Delivery timing and queue',rows:rows({display_seconds:value.display_seconds,queue:value.queue??{cooldown_seconds:null,max_pending:null}})},
  ];
}

export function processingEnvelope(value:unknown):ProcessingPresets{
  if(!value||typeof value!=='object'||!Array.isArray((value as ProcessingPresets).presets)||!(value as ProcessingPresets).current)throw new Error('Heart returned incomplete processing presets. Refresh the preset list before saving.');
  return value as ProcessingPresets;
}
