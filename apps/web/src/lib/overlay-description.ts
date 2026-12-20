import type {Appearance} from './api';
import type {OverlayBlock} from './overlay-blocks';

export type GoalDesign={accent:string;position:'top'|'middle'|'bottom';align:'left'|'center'|'right';theme:'dark'|'light'|'clear';width:'portrait'|'landscape'};
const hex=/^#[a-f\d]{6}$/i;
export const defaultGoalDesign:GoalDesign={accent:'#da846f',position:'middle',align:'center',theme:'dark',width:'landscape'};

export function readGoalDesign(options:URLSearchParams):GoalDesign {
  const accent=options.get('accent')??'';
  const position=options.get('position');
  const align=options.get('align');
  const theme=options.get('theme');
  return {accent:hex.test(accent)?accent:defaultGoalDesign.accent,
    position:position==='top'||position==='bottom'?position:'middle',
    align:align==='left'||align==='right'?align:'center',
    theme:theme==='light'||theme==='clear'?theme:'dark',width:options.get('format')==='portrait'?'portrait':'landscape'};
}

const swatches:[RegExp,string][]=[
  [/\b(teal|turquoise|turkus)\b/i,'#5edac4'],[/\b(gold|amber|złoty|złoto)\b/i,'#f6c462'],
  [/\b(red|scarlet|czerwony)\b/i,'#f17670'],[/\b(blue|glacier|błękit|niebieski)\b/i,'#88bdfa'],
  [/\b(lime|green|zielony)\b/i,'#a6df83'],[/\b(pink|rose|różowy)\b/i,'#f5a5c6'],
  [/\b(purple|violet|fiolet)\b/i,'#bcadff'],[/\b(orange|pomarańczowy)\b/i,'#fc9e68'],
];

export function describeOverlay(description:string,previous:Appearance){
  const words=description.normalize('NFC').toLowerCase();
  const colors=description.match(/#[a-f\d]{6}\b/gi)??[];
  const picked=colors[0]??swatches.find(([pattern])=>pattern.test(words))?.[1];
  const customName=description.match(/["„“]([^"”\r\n]{1,80})["”]/)?.[1]?.trim();
  const portrait=/\b(portrait|vertical|9\s*:\s*16|pionowy|pionie)\b/.test(words);
  const quiet=/(?:no|less|reduced|without) (?:motion|animation)|static|calm|spokoj|bez animacji/.test(words);
  const readable=/readab|high contrast|accessib|clean|minimal|czytel/.test(words);
  const bottom=/bottom|lower.third|doln|na dole/.test(words);
  const top=/\btop\b|górn|u góry/.test(words);
  const clean=/transparent|przezrocz/.test(words);
  const light=!clean&&/white|light background|jasn|biały/.test(words);
  const goal=/donation goal|fundrais|progress bar|sub goal|goal bar|cel (zbiórki|donacji)|pasek postępu/.test(words);
  const persona=/persona|reply|replies|respond|odpowie/.test(words);
  const visual=!/(no (avatar|head|visualizer)|without (an? )?(avatar|head)|bez awatara)/.test(words)&&/avatar|talking head|visualizer|głowa/.test(words);
  const blocks:OverlayBlock[]=['headline','supporter','message'];
  if(visual)blocks.unshift('visual');
  if(/\b(amount badge|badge|kwota)\b/.test(words))blocks.push('amount');
  if(/progress|follow (the )?speech|postęp/.test(words))blocks.push('progress');
  const position=bottom?'bottom':top?'top':'middle';
  const align=/\bleft\b|z lewej/.test(words)?'left':/\bright\b|z prawej/.test(words)?'right':'center';
  const accent=picked??previous.accent??defaultGoalDesign.accent;
  const design:Appearance={...previous,accent,
    width:portrait?460:bottom?970:readable?820:720,height:portrait?440:bottom?205:350,
    position_x:align==='left'?28:align==='right'?72:50,
    position_y:bottom?76:top?23:50,align:bottom?'left':'center',font_family:'sans',font_size:readable?32:28,
    caption_color:light?'#151c26':'#f7f8fb',background_color:colors[1]??(light?'#f4f5f8':'#151b24'),
    background_opacity:clean?0:.93,background_style:/gradient|przejście kolor/.test(words)?'gradient':'solid',
    background_asset:null,border_style:clean?'none':'solid',border_radius:/sharp corners|square corners/.test(words)?0:16,
    block_order:blocks,block_layout:bottom?'lower-third':visual&&!portrait?'media-left':'stack',
    headline_text:customName||(persona?'Chat reply':'New supporter'),sticker_asset:null,
    motion:quiet?'reduced':'system',enter_animation:quiet?'none':bottom?'slide':'fade',exit_animation:quiet?'none':'fade',
    text_animation:quiet?'none':/typewrit|maszyn/.test(words)?'typewriter':/word by word|karaoke/.test(words)?'spotlight':'fade',
  };
  const goalDesign:GoalDesign={accent,position,align,theme:clean?'clear':light?'light':'dark',width:portrait?'portrait':'landscape'};
  return {design,goalDesign,goal,persona,summary:[portrait?'Portrait':'Landscape',position==='middle'?'Centered':position==='top'?'Top':'Bottom',
    quiet?'Static':design.text_animation==='typewriter'?'Typewriter':'Gentle motion',light?'Light':clean?'Transparent':'Dark']};
}
