export const blockNames = {
  visual: 'Talking head or visualizer',
  supporter: 'Supporter and amount',
  message: 'Spoken message',
  headline: 'Headline',
  divider: 'Divider',
  sticker: 'Sticker or GIF',
  note: 'Footer text',
  amount: 'Amount badge',
  event: 'Alert label',
  initials: 'Supporter initials',
  channel: 'Channel tag',
  timestamp: 'Alert time',
  progress: 'Playback progress',
} as const;
export type OverlayBlock = keyof typeof blockNames;

export const blockGroups: Record<string, readonly OverlayBlock[]> = {
  'Alert details': ['supporter','amount','event','timestamp','progress'],
  'Text': ['message','headline','note','channel'],
  'Graphics': ['visual','initials','sticker','divider'],
};

export const layoutNames = {
  stack: 'Stacked',
  'media-left': 'Graphic on left',
  'media-right': 'Graphic on right',
  'lower-third': 'Bottom aligned',
} as const;
export const stickerNames = {
  star: 'Star', heart: 'Heart', sparkles: 'Sparkles', crown: 'Crown',
  gamepad: 'Controller', mic: 'Microphone', gift: 'Gift', flame: 'Flame',
} as const;

export type OverlayBlockAppearance = {
  block_layout?: keyof typeof layoutNames;
  block_order?: OverlayBlock[];
  supporter_format?: 'full'|'name'|'amount';
  headline_text?: string;
  note_text?: string;
  divider_style?: 'line'|'dash'|'gradient';
  sticker_icon?: keyof typeof stickerNames;
  sticker_asset?: string|null;
  sticker_size?: number;
  caption_color?: string|null;
  panel_padding?: number|null;
  block_gap?: number|null;
  amount_style?: 'pill'|'ticket'|'plain';
  event_donation_text?: string;
  event_reply_text?: string;
  initials_shape?: 'circle'|'rounded'|'square';
  channel_text?: string;
  timestamp_format?: '24h'|'12h';
  progress_style?: 'bar'|'segments';
};

export const overlayBlockDefaults: Required<OverlayBlockAppearance> = {
  block_layout: 'stack', block_order: ['visual','supporter','message'], supporter_format: 'full',
  headline_text: 'New supporter', note_text: 'Thanks for the support!', divider_style: 'line',
  sticker_icon: 'star', sticker_asset: null, sticker_size: 48, caption_color: null,
  panel_padding: null, block_gap: null,
  amount_style:'pill', event_donation_text:'Donation', event_reply_text:'AI reply',
  initials_shape:'circle', channel_text:'Your channel', timestamp_format:'24h', progress_style:'bar',
};

export function sideGraphic(layout: keyof typeof layoutNames, width: number, order: readonly OverlayBlock[]): 'visual'|'sticker'|'initials'|null {
  if ((layout!=='media-left' && layout!=='media-right') || width<420 || order.length<2) return null;
  if (order.includes('visual')) return 'visual';
  if (order.includes('sticker')) return 'sticker';
  return order.includes('initials')?'initials':null;
}

/** Fixed HTML wrappers can originate outside Mymio. Only accept the same public fields as Heart. */
export function validOverlayBlocks(value: Required<OverlayBlockAppearance>) {
  function between(n:unknown,min:number,max:number) {
    return typeof n==='number' && Number.isInteger(n) && n>=min && n<=max;
  }
  return typeof value.block_layout==='string' && Object.hasOwn(layoutNames,value.block_layout)
    && typeof value.sticker_icon==='string' && Object.hasOwn(stickerNames,value.sticker_icon)
    && Array.isArray(value.block_order) && value.block_order.length>0 && value.block_order.length<=Object.keys(blockNames).length
    && new Set(value.block_order).size===value.block_order.length && value.block_order.every(id=>typeof id==='string' && Object.hasOwn(blockNames,id))
    && ['full','name','amount'].includes(value.supporter_format) && ['line','dash','gradient'].includes(value.divider_style)
    && typeof value.headline_text==='string' && [...value.headline_text].length<=80
    && typeof value.note_text==='string' && [...value.note_text].length<=120
    && ['pill','ticket','plain'].includes(value.amount_style) && ['circle','rounded','square'].includes(value.initials_shape)
    && ['24h','12h'].includes(value.timestamp_format) && ['bar','segments'].includes(value.progress_style)
    && [value.event_donation_text,value.event_reply_text].every(text=>typeof text==='string'&&[...text].length<=36)
    && typeof value.channel_text==='string' && [...value.channel_text].length<=48
    && between(value.sticker_size,24,160)
    && (value.caption_color===null || typeof value.caption_color==='string' && /^#[a-f\d]{6}$/i.test(value.caption_color))
    && (value.panel_padding===null || between(value.panel_padding,0,64))
    && (value.block_gap===null || between(value.block_gap,0,32))
    && (value.sticker_asset===null || typeof value.sticker_asset==='string' && value.sticker_asset.length<=1_400_000
      && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value.sticker_asset));
}
