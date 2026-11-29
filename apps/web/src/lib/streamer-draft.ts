import type {Appearance,LiveSettings} from './api';

export type StreamerDraft={version:1;appearance:Appearance;settings:LiveSettings;baseAppearance:Appearance;baseSettings:LiveSettings;baseKnown:boolean};

/** Draft and baseline can share the same large image across several presets and mouth poses. */
export function encodeStreamerDraft(draft:StreamerDraft){
  const images:string[]=[];
  const indices=new Map<string,number>();
  function imageReference(value:unknown){
    if(typeof value!=='string'||!value.startsWith('data:image/'))return value;
    const known=indices.get(value);
    if(known!==undefined)return known;
    const index=images.length;
    images.push(value);indices.set(value,index);
    return index;
  }
  // Traverse the draft before serializing its image table.
  return JSON.stringify({version:2,draft,images},(key,value)=>{
    if(key==='background_asset'||key==='sticker_asset')return imageReference(value);
    if(key==='custom_assets'&&Array.isArray(value))return value.map(imageReference);
    return value;
  });
}

export function decodeStreamerDraft(text:string):unknown{
  const stored=JSON.parse(text);
  if(stored?.version!==2)return stored;
  if(!Array.isArray(stored.images)||!stored.draft)throw new SyntaxError('Unreadable overlay draft');
  function image(value:unknown){
    if(typeof value!=='number')return value;
    const data=stored.images[value];
    if(!Number.isInteger(value)||typeof data!=='string'||!data.startsWith('data:image/'))throw new SyntaxError('Missing draft artwork');
    return data;
  }
  function restore(design:Record<string,unknown>|undefined){
    if(!design||typeof design!=='object')return;
    for(const key of ['background_asset','sticker_asset']){
      if(key in design)design[key]=image(design[key]);
    }
    if(Array.isArray(design.custom_assets))design.custom_assets=design.custom_assets.map(image);
  }
  const draft=stored.draft;
  for(const look of [draft.appearance,draft.baseAppearance])restore(look);
  for(const settings of [draft.settings,draft.baseSettings]){
    if(Array.isArray(settings?.appearances))for(const preset of settings.appearances)restore(preset?.appearance);
  }
  return draft;
}
