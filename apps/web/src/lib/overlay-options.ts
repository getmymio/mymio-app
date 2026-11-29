/** Shared by the Live editor, OBS wrapper and private sandbox. IDs are saved in designs. */
export const overlayEntryOptions = [
  ['fade','Fade in'], ['slide','Slide up'], ['slide-left','Slide from left'], ['glide-right','Glide from right'],
  ['pop','Pop in'], ['zoom','Zoom in'], ['bounce','Bounce in'], ['flip','Flip in'],
  ['wipe','Curtain wipe'], ['iris','Iris open'], ['drop','Drop in'], ['swing','Swing in'], ['unfold','Unfold'],
  ['none','No entry animation'],
] as const;
export const overlayExitOptions = [
  ['fade','Fade out'], ['slide','Slide up'], ['slide-right','Slide right'], ['shrink','Shrink away'],
  ['blur','Blur away'], ['wipe','Curtain close'], ['iris','Iris close'], ['drop','Fall away'],
  ['tilt','Tilt away'], ['fold','Fold away'], ['none','No exit animation'],
] as const;
export const overlayTextOptions = [
  ['words','Word by word'], ['typewriter','Typewriter'], ['fade','Fade words'], ['rise','Rise in'],
  ['bounce','Bounce in'], ['blur','Focus in'], ['wipe','Wipe across'], ['pop','Stamp on'],
  ['tilt','Tilt into place'], ['glide','Side glide'], ['roll','Roll up'], ['stretch','Stretch in'],
  ['spotlight','Follow the spoken word'], ['none','Show full text'],
] as const;
export type OverlayEntry = (typeof overlayEntryOptions)[number][0];
export type OverlayExit = (typeof overlayExitOptions)[number][0];
export type OverlayText = (typeof overlayTextOptions)[number][0];

export const headMotionOptions = [
  ['classic','Natural bounce'], ['still','Mouth only'], ['nod','Nod'], ['sway','Side sway'], ['spring','Squash and stretch'],
  ['pulse','Pulse'], ['drift','Float up'], ['tilt','Lean closer'],
] as const;
export const headFrameOptions = [['open','Unframed'],['square','Square crop'],['rounded','Rounded crop'],['circle','Circle crop']] as const;

export type OverlayMotionFields = {
  enter_animation?:OverlayEntry;
  exit_animation?:OverlayExit;
  text_animation?:OverlayText;
  text_reveal_ms?:number;
  head_motion?:(typeof headMotionOptions)[number][0];
  head_frame?:(typeof headFrameOptions)[number][0];
  head_zoom?:number;
  head_pan_x?:number;
  head_pan_y?:number;
  head_flip?:boolean;
  head_rotation?:number;
  head_hue?:number;
  head_intensity?:number;
  head_sensitivity?:number;
  head_color?:string|null;
  head_hair?:string|null;
  head_skin?:string|null;
};

export const headDefaults = {
  head_motion:'classic',head_frame:'open',head_zoom:1,head_pan_x:0,head_pan_y:0,head_flip:false,
  head_rotation:0,head_hue:0,head_intensity:1,head_sensitivity:1,head_color:null,head_hair:null,head_skin:null,
} as const;

/** Older wrappers omit these fields; the renderer applies the same defaults as Heart. */
export function validMotionFields(value:OverlayMotionFields){
  const options = (list:ReadonlyArray<readonly [string,string]>,id:unknown)=>id===undefined||list.some(([value])=>value===id);
  const within = (n:unknown,min:number,max:number,integer=false)=>n===undefined||
    (typeof n==='number'&&Number.isFinite(n)&&n>=min&&n<=max&&(!integer||Number.isInteger(n)));
  return options(overlayEntryOptions,value.enter_animation)&&options(overlayExitOptions,value.exit_animation)
    &&options(overlayTextOptions,value.text_animation)&&within(value.text_reveal_ms,0,1500,true)
    &&options(headMotionOptions,value.head_motion)&&options(headFrameOptions,value.head_frame)
    &&within(value.head_zoom,.5,2)&&within(value.head_pan_x,-50,50)&&within(value.head_pan_y,-50,50)
    &&within(value.head_rotation,-30,30)&&within(value.head_hue,-180,180)
    &&within(value.head_sensitivity,.25,3)&&within(value.head_intensity,0,2)
    &&[value.head_color,value.head_hair,value.head_skin].every(color=>color==null||typeof color==='string'&&/^#[0-9a-f]{6}$/i.test(color))
    &&(value.head_flip===undefined||typeof value.head_flip==='boolean');
}
