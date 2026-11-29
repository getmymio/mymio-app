import type {Appearance} from './api';
import type {OverlayBlock} from './overlay-blocks';
import {defaultAppearance} from './streamer-defaults';

export const templateFormats = ['Lower thirds', 'Character cards', 'Spotlights', 'Captions', 'Broadcast'] as const;
export type TemplateFormat = typeof templateFormats[number];
type Design = Partial<Appearance>;
export type OverlayTemplate = {id:string; name:string; format:TemplateFormat; description:string; design:Design};

export function overlayPresetNameTaken(name:string,presetNames:readonly string[]):boolean {
  const key=(value:string)=>value.trim().normalize('NFC').toLowerCase();
  const wanted=key(name);
  return wanted==='base style'||presetNames.some(existing=>key(existing)===wanted);
}

export function suggestedPresetName(base:string,presetNames:readonly string[]):string {
  let candidate=base.slice(0,80);
  for(let copy=2;overlayPresetNameTaken(candidate,presetNames);copy++){
    const suffix=` (${copy})`;
    candidate=base.slice(0,80-suffix.length).trimEnd()+suffix;
  }
  return candidate;
}

const formats:Record<TemplateFormat,Design> = {
  'Lower thirds': {width:960,height:250,position_x:8,position_y:91,block_layout:'lower-third',block_order:['visual','supporter','message'],align:'left',font_family:'sans',font_size:36,panel_padding:24,block_gap:8},
  'Character cards': {width:760,height:340,position_x:8,position_y:80,block_layout:'media-left',block_order:['visual','supporter','message'],visualizer:'avatar',head_frame:'circle',align:'left',font_family:'sans',font_size:32,panel_padding:22},
  'Spotlights': {width:760,height:520,position_x:50,position_y:38,block_layout:'stack',block_order:['sticker','headline','supporter','message'],align:'center',font_size:40,panel_padding:28,block_gap:10},
  'Captions': {width:1060,height:260,position_x:50,position_y:91,block_layout:'stack',block_order:['supporter','message'],align:'left',font_family:'sans',font_size:38,panel_padding:24,block_gap:8},
  'Broadcast': {width:900,height:330,position_x:90,position_y:12,block_layout:'media-right',block_order:['visual','headline','supporter','message'],align:'left',font_family:'sans',font_size:32,panel_padding:22,block_gap:8}
};
export const palettes = {
  lagoon: {name:'Lagoon', accent:'#56e1cd', background_color:'#102c34', caption_color:'#edfffb'},
  ember: {name:'Ember', accent:'#ff986e', background_color:'#321d24', caption_color:'#fff1df'},
  ultraviolet: {name:'Ultraviolet', accent:'#ce9bff', background_color:'#251b3c', caption_color:'#f5ecff'},
  butter: {name:'Marigold', accent:'#f6d06e', background_color:'#29261b', caption_color:'#fff9e7'},
  ice: {name:'Glacier', accent:'#99cbff', background_color:'#172537', caption_color:'#f0f8ff'},
  cherry: {name:'Cherry', accent:'#ff94ad', background_color:'#361d32', caption_color:'#fff0f3'},
  fern: {name:'Fern', accent:'#a1dd9b', background_color:'#1e3027', caption_color:'#f5faeb'},
  paper: {name:'Ink', accent:'#263550', background_color:'#f6efe3', caption_color:'#172332'},
  blueprint: {name:'Blueprint', accent:'#a9dcff', background_color:'#173d69', caption_color:'#f5faff'},
  terracotta: {name:'Terracotta', accent:'#8c3629', background_color:'#fbdfbf', caption_color:'#37231d'},
  orchid: {name:'Orchid', accent:'#713958', background_color:'#f4dfeb', caption_color:'#332534'},
  midnight: {name:'Midnight', accent:'#d3df66', background_color:'#182421', caption_color:'#f1f8ef'}
} as const;
export type Palette = keyof typeof palettes;
function colors(key:Palette):Design {
  const {accent,background_color,caption_color}=palettes[key];
  return {accent,background_color,caption_color};
}
function template(id:string,name:string,format:TemplateFormat,palette:Palette,description:string,design:Design):OverlayTemplate {
  return {id,name,format,description,design:{background_opacity:.95,background_style:'solid',border_style:'none',...formats[format],...colors(palette),...design}};
}

export const overlayTemplates:OverlayTemplate[] = [
  template('night-frequency','Night Frequency','Lower thirds','lagoon','A low, left-aligned audio strip with a live spectrum.',{visualizer:'waveform',typography:'neon',background_style:'grid',border_style:'solid',border_radius:10,enter_animation:'wipe',exit_animation:'wipe',text_animation:'glide'}),
  template('velvet-radio','Velvet Radio','Lower thirds','cherry','A soft radio panel with a pulse and editorial lettering.',{visualizer:'circle',typography:'kinetic',font_family:'serif',background_style:'gradient',border_radius:42,text_animation:'fade'}),
  template('arcade-ticket','Arcade Ticket','Lower thirds','butter','An angular ticket with bouncing text and a double border.',{visualizer:'bars',typography:'comic',border_style:'double',border_radius:3,background_style:'dots',text_animation:'bounce',enter_animation:'pop'}),
  template('field-report','Field Report','Lower thirds','paper','A light press strip with a headline and a rule.',{visualizer:'bars',block_order:['headline','divider','supporter','message'],headline_text:'Field report',divider_style:'line',font_family:'serif',border_radius:0,typography:'kinetic',text_animation:'wipe',enter_animation:'unfold'}),
  template('cat-cafe','Cat Café','Character cards','ember','A round cat portrait on a warm, gently animated card.',{avatar:'cat',head_motion:'nod',head_frame:'circle',background_style:'dots',border_radius:32,typography:'kinetic',text_animation:'fade'}),
  template('owl-after-dark','Owl After Dark','Character cards','ultraviolet','A floating owl shares a luminous side panel with the message.',{avatar:'owl',head_motion:'drift',head_frame:'open',block_layout:'media-right',background_style:'gradient',border_style:'glow',typography:'neon',text_animation:'blur'}),
  template('pixel-party','Pixel Party','Character cards','fern','A bouncy pixel goblin in a square arcade frame.',{avatar:'goblin',head_frame:'square',head_motion:'spring',font_family:'mono',background_style:'grid',border_style:'double',border_radius:0,typography:'comic',enter_animation:'bounce',text_animation:'bounce'}),
  template('from-plock','From Płock','Character cards','ice','Plocek in a rounded portrait with a simple spoken caption.',{avatar:'plocek',head_frame:'rounded',head_motion:'sway',supporter_format:'name',typography:'kinetic',border_style:'solid',text_animation:'spotlight'}),
  template('golden-hour','Golden Hour','Spotlights','butter','A centered supporter dedication with a crown and soft light.',{headline_text:'Thank you',sticker_icon:'crown',sticker_size:72,enter_animation:'iris',exit_animation:'iris',border_style:'double',background_style:'gradient',typography:'kinetic',font_family:'serif',text_animation:'rise'}),
  template('encore','Encore','Spotlights','cherry','An energetic full-card entrance for a celebration.',{headline_text:'Encore!',sticker_icon:'sparkles',sticker_size:76,border_style:'glow',background_style:'dots',typography:'comic',enter_animation:'swing',exit_animation:'tilt',text_animation:'pop'}),
  template('campfire','Campfire','Spotlights','ember','A warm, quiet dedication with an open flame.',{headline_text:'Around the campfire',sticker_icon:'flame',sticker_size:56,block_order:['sticker','headline','divider','supporter','message'],divider_style:'gradient',font_family:'serif',typography:'kinetic',text_animation:'fade',border_radius:36}),
  template('high-score','High Score','Spotlights','lagoon','An arcade scoreboard with a gamepad and typed lettering.',{headline_text:'High score',sticker_icon:'gamepad',font_family:'mono',background_style:'grid',border_style:'solid',border_radius:2,typography:'matrix',text_animation:'typewriter',enter_animation:'zoom'}),
  template('clear-caption','Clear Caption','Captions','ice','Large, high-contrast captions with no animation.',{background_color:'#111820',caption_color:'#ffffff',font_size:48,background_opacity:1,enter_animation:'none',exit_animation:'none',text_animation:'none',supporter_format:'name'}),
  template('open-subtitles','Open Subtitles','Captions','butter','Centered, two-line-style captions in a dark lower panel.',{block_order:['message'],font_size:52,align:'center',background_opacity:.84,border_radius:12,typography:'kinetic',text_animation:'words'}),
  template('terminal-log','Terminal Log','Captions','fern','A terminal header, dashed separator and typed message.',{block_order:['headline','divider','supporter','message'],headline_text:'Chat log',divider_style:'dash',font_family:'mono',typography:'matrix',border_radius:0,border_style:'solid',text_animation:'typewriter'}),
  template('book-club','Book Club','Captions','paper','A light editorial pull quote with a separate byline.',{block_order:['message','divider','supporter'],supporter_format:'name',font_family:'serif',font_size:46,divider_style:'line',border_radius:4,typography:'kinetic',enter_animation:'unfold',exit_animation:'fold',text_animation:'wipe'}),
  template('open-mic','Open Mic','Broadcast','ember','A broadcast mic and supporter callout in the top corner.',{visualizer:'bars',headline_text:'On the mic',block_layout:'media-left',sticker_icon:'mic',block_order:['sticker','headline','supporter','message'],background_style:'gradient',typography:'kinetic',text_animation:'words'}),
  template('match-desk','Match Desk','Broadcast','ice','A sharp sports-desk banner with a spectrum and block lettering.',{visualizer:'waveform',headline_text:'From the stands',font_family:'mono',border_radius:0,border_style:'solid',background_style:'grid',typography:'kinetic',text_animation:'stretch',enter_animation:'glide-right'}),
  template('listener-line','Listener Line','Broadcast','lagoon','An on-air pulse with the supporter on a dedicated line.',{visualizer:'circle',headline_text:'Listener line',block_layout:'media-left',background_style:'dots',border_radius:30,typography:'neon',text_animation:'fade'}),
  template('after-hours','After Hours','Broadcast','ultraviolet','A late-night bulletin with a host on the right.',{visualizer:'avatar',avatar:'dj',head_motion:'tilt',head_frame:'rounded',headline_text:'After hours',font_family:'serif',background_style:'gradient',border_style:'glow',typography:'kinetic',text_animation:'blur'}),

  template('pit-wall','Pit Wall','Lower thirds','midnight','A compact timing strip with a race-clock timestamp and a segmented speech meter.',{
    block_order:['timestamp','supporter','message','progress'],progress_style:'segments',font_family:'mono',border_radius:3,
    background_style:'grid',typography:'kinetic',enter_animation:'wipe',exit_animation:'wipe',text_animation:'glide'
  }),
  template('first-class','First Class','Lower thirds','terracotta','A printed supporter ticket with a separate amount and a torn-edge-style rule.',{
    block_order:['amount','supporter','divider','message'],amount_style:'ticket',supporter_format:'name',divider_style:'dash',
    font_family:'serif',border_radius:6,border_style:'double',typography:'kinetic',enter_animation:'unfold',text_animation:'fade'
  }),
  template('pen-pal','Pen Pal','Lower thirds','orchid','A signed note with a supporter monogram beside large, quiet lettering.',{
    block_order:['initials','supporter','message'],initials_shape:'rounded',supporter_format:'name',block_layout:'media-left',
    background_opacity:1,font_size:38,border_radius:22,typography:'kinetic',enter_animation:'fade',text_animation:'none'
  }),
  template('sound-check','Sound Check','Lower thirds','blueprint','A frequency strip marked with the channel label and a thin playback line.',{
    block_order:['visual','channel','message','progress'],channel_text:'Sound check',visualizer:'waveform',block_layout:'media-right',
    progress_style:'bar',font_family:'mono',background_style:'grid',border_radius:4,typography:'neon',text_animation:'spotlight'
  }),
  template('dragon-keeper','Dragon Keeper','Character cards','ultraviolet','A neon dragon guards a bright contribution badge in a fantasy character card.',{
    avatar:'dragon',head_motion:'tilt',head_frame:'open',block_order:['visual','amount','supporter','message'],amount_style:'pill',
    supporter_format:'name',background_style:'gradient',border_style:'glow',border_radius:26,typography:'neon',text_animation:'rise'
  }),
  template('sketchbook-host','Sketchbook Host','Character cards','paper','Lena introduces a message on a light, ruled artist’s card.',{
    avatar:'everyday-woman',head_motion:'nod',head_frame:'rounded',block_order:['visual','channel','divider','message'],
    channel_text:'From the sketchbook',divider_style:'line',font_family:'serif',border_style:'solid',border_radius:5,typography:'kinetic',text_animation:'wipe'
  }),
  template('shiba-mail','Shiba Mail','Character cards','terracotta','A Shiba Inu delivers a stamped thank-you note with the sender’s name.',{
    avatar:'shiba',head_motion:'spring',head_frame:'circle',block_order:['visual','event','supporter','message'],
    event_donation_text:'Special delivery',event_reply_text:'Return mail',supporter_format:'name',background_style:'dots',
    border_style:'double',border_radius:14,typography:'comic',enter_animation:'pop',text_animation:'roll'
  }),
  template('woodland-oracle','Woodland Oracle','Character cards','fern','An elven mage floats next to a serif message and its closing signature.',{
    avatar:'elf',head_motion:'drift',head_frame:'open',block_layout:'media-right',block_order:['visual','message','divider','note'],
    note_text:'A message from {{name}}',divider_style:'gradient',background_style:'gradient',font_family:'serif',border_radius:28,
    typography:'kinetic',enter_animation:'iris',exit_animation:'iris',text_animation:'fade'
  }),
  template('gift-receipt','Gift Receipt','Spotlights','paper','A receipt with a prominent amount, a timestamp and the supporter’s message.',{
    block_order:['event','amount','timestamp','divider','message'],event_donation_text:'Support received',event_reply_text:'Reply received',
    amount_style:'plain',timestamp_format:'24h',divider_style:'dash',align:'left',font_family:'mono',border_radius:1,
    border_style:'solid',typography:'kinetic',enter_animation:'drop',exit_animation:'fold',text_animation:'typewriter'
  }),
  template('standing-ovation','Standing Ovation','Spotlights','orchid','A theatre dedication topped by supporter initials and a velvet-pink headline.',{
    block_order:['initials','headline','supporter','message'],initials_shape:'circle',headline_text:'Standing ovation',supporter_format:'name',
    background_style:'gradient',font_family:'serif',border_style:'double',border_radius:32,typography:'kinetic',enter_animation:'unfold',text_animation:'rise'
  }),
  template('quest-complete','Quest Complete','Spotlights','midnight','A game reward card with a controller, an achievement label and a segmented meter.',{
    block_order:['sticker','event','message','progress'],sticker_icon:'gamepad',sticker_size:72,
    event_donation_text:'Quest complete',event_reply_text:'Quest update',progress_style:'segments',font_family:'mono',background_style:'grid',
    border_style:'solid',border_radius:3,typography:'comic',enter_animation:'zoom',exit_animation:'shrink',text_animation:'pop'
  }),
  template('pressed-flower','Pressed Flower','Spotlights','fern','A quiet dedication in a botanical frame with a heart and signed footer.',{
    block_order:['sticker','message','divider','note'],sticker_icon:'heart',sticker_size:50,note_text:'With thanks to {{name}}',
    divider_style:'gradient',font_family:'serif',border_radius:38,border_style:'double',background_style:'gradient',
    typography:'kinetic',enter_animation:'fade',exit_animation:'fade',text_animation:'none'
  }),
  template('reading-ribbon','Reading Ribbon','Captions','midnight','Large, still captions with a narrow progress line for following the spoken message.',{
    block_order:['message','progress'],progress_style:'bar',font_size:52,align:'left',background_opacity:1,border_radius:8,
    typography:'kinetic',enter_animation:'none',exit_animation:'none',text_animation:'none'
  }),
  template('silent-cinema','Silent Cinema','Captions','butter','A centered silent-film intertitle with a double frame and a small signature.',{
    block_order:['message','divider','supporter'],supporter_format:'name',font_family:'serif',align:'center',border_style:'double',
    background_color:'#1c1916',caption_color:'#fbedd5',border_radius:2,divider_style:'gradient',font_size:42,typography:'kinetic',text_animation:'fade'
  }),
  template('transcript-slip','Transcript Slip','Captions','blueprint','A timestamped transcript on blueprint paper with the speaker’s name above each line.',{
    block_order:['timestamp','supporter','message'],timestamp_format:'24h',supporter_format:'name',font_family:'mono',
    background_style:'grid',border_radius:3,border_style:'solid',typography:'kinetic',enter_animation:'wipe',text_animation:'typewriter'
  }),
  template('poetry-margin','Poetry Margin','Captions','orchid','An editorial poetry card with a left-aligned message and a signed byline.',{
    block_order:['channel','message','note'],channel_text:'Open verse',note_text:'— {{name}}',font_family:'serif',
    border_radius:2,panel_padding:32,background_opacity:1,typography:'kinetic',enter_animation:'unfold',text_animation:'spotlight'
  }),
  template('newswire','Newswire','Broadcast','paper','A wire-service bulletin with a desk label, a local timestamp and a sharp press rule.',{
    block_layout:'stack',block_order:['channel','timestamp','divider','message'],channel_text:'Community wire',
    divider_style:'line',timestamp_format:'24h',font_family:'mono',border_radius:0,border_style:'solid',typography:'kinetic',text_animation:'wipe'
  }),
  template('flight-deck','Flight Deck','Broadcast','blueprint','A compact flight instrument with a pulse circle, callsign and progress segments.',{
    block_order:['visual','channel','supporter','message','progress'],visualizer:'circle',channel_text:'Flight deck',
    supporter_format:'name',progress_style:'segments',background_style:'grid',border_style:'solid',font_family:'mono',
    border_radius:8,typography:'neon',enter_animation:'glide-right',text_animation:'glide'
  }),
  template('sideline-reporter','Sideline Reporter','Broadcast','fern','A human presenter delivers a short field update next to a rounded portrait.',{
    block_order:['visual','event','supporter','message'],visualizer:'avatar',avatar:'everyday-curly',head_motion:'nod',head_frame:'rounded',
    event_donation_text:'From the sideline',event_reply_text:'Back to the desk',supporter_format:'name',background_opacity:1,
    border_radius:12,typography:'kinetic',enter_animation:'slide-left',text_animation:'words'
  }),
  template('late-edition','Late Edition','Broadcast','cherry','A late-night dispatch with the on-air name, a clock and a moving voice bar.',{
    block_order:['visual','timestamp','headline','message'],visualizer:'bars',timestamp_format:'12h',headline_text:'Late edition',
    block_layout:'media-left',background_style:'dots',border_radius:20,typography:'kinetic',font_family:'serif',
    enter_animation:'fade',exit_animation:'blur',text_animation:'spotlight'
  })
];

export type Variation = {format:'original'|TemplateFormat; palette:'original'|Palette; energy:'original'|'quiet'|'rhythmic'|'punchy'|'still'; graphic:'original'|'bars'|'circle'|'waveform'|'avatar'|'text'};
export const originalVariation:Variation={format:'original',palette:'original',energy:'original',graphic:'original'};
const energies:Record<Exclude<Variation['energy'],'original'>,Design> = {
  quiet:{enter_animation:'fade',exit_animation:'fade',text_animation:'fade',head_motion:'drift',enter_ms:550,exit_ms:450},
  rhythmic:{enter_animation:'glide-right',exit_animation:'slide-right',text_animation:'glide',head_motion:'nod',enter_ms:350,exit_ms:300},
  punchy:{enter_animation:'pop',exit_animation:'shrink',text_animation:'bounce',head_motion:'spring',enter_ms:260,exit_ms:200},
  still:{enter_animation:'none',exit_animation:'none',text_animation:'none',head_motion:'still',motion:'reduced'}
};

function arrangeDraft(order:OverlayBlock[],format:TemplateFormat):OverlayBlock[]{
  if(format==='Captions'){
    const content=order.filter(block=>block!=='visual');
    if(!content.length)return ['supporter','message'];
    return content.includes('message')?content:[...content,'message'];
  }
  if(format==='Character cards'&&!order.includes('visual'))return ['visual',...order];
  if(format==='Spotlights'&&!order.includes('sticker'))return ['sticker',...order];
  return order;
}

type TemplateSource=Omit<OverlayTemplate,'format'>&{format:TemplateFormat|null};
export function createTemplateDesign(item:TemplateSource, variation:Variation, current:Appearance, keepArt:boolean):Required<Appearance> {
  const result={...defaultAppearance,...item.design};
  if(variation.format!=='original'&&(item.id==='draft'||variation.format!==item.format)){
    const {block_order,font_family,font_size,head_frame}=result;
    Object.assign(result,formats[variation.format]);
    if(item.id==='draft'){
      Object.assign(result,{font_family,font_size,head_frame});
      result.block_order=arrangeDraft(block_order,variation.format);
    }
    if(result.block_order.includes('headline')&&!result.headline_text)result.headline_text='Stream update';
  }
  if(variation.palette!=='original')Object.assign(result,colors(variation.palette));
  if(variation.energy!=='original')Object.assign(result,energies[variation.energy]);
  if(variation.graphic!=='original'){
    if(variation.graphic==='text'){
      const text=result.block_order.filter(block=>block!=='visual'&&block!=='sticker');
      result.block_order=text.includes('message')?text:[...text,'message'];
    }else{
      result.visualizer=variation.graphic;
      if(!result.block_order.includes('visual')){
        result.block_order=result.block_order.includes('sticker')
          ?result.block_order.map(block=>block==='sticker'?'visual':block)
          :['visual',...result.block_order];
      }
    }
  }
  if(keepArt){
    if(current.custom_assets.length){
      result.custom_assets=current.custom_assets;
      // The mouth images share one crop and one amplitude gate calibrated to those images.
      result.head_zoom=current.head_zoom??defaultAppearance.head_zoom;
      result.head_pan_x=current.head_pan_x??defaultAppearance.head_pan_x;
      result.head_pan_y=current.head_pan_y??defaultAppearance.head_pan_y;
      result.head_rotation=current.head_rotation??defaultAppearance.head_rotation;
      result.head_flip=current.head_flip??defaultAppearance.head_flip;
      result.head_hue=current.head_hue??defaultAppearance.head_hue;
      result.head_sensitivity=current.head_sensitivity??defaultAppearance.head_sensitivity;
    }
    if(current.background_asset){
      result.background_asset=current.background_asset;
      result.background_fit=current.background_fit??defaultAppearance.background_fit;
      result.background_image_opacity=current.background_image_opacity??defaultAppearance.background_image_opacity;
    }
    if(current.sticker_asset)result.sticker_asset=current.sticker_asset;
  }else{
    result.custom_assets=[];
    result.background_asset=null;
    result.sticker_asset=null;
  }
  result.soundtrack=current.soundtrack??null;
  if(current.motion==='reduced')result.motion='reduced';
  return result;
}
