/** Expand connection-local image references before a design reaches the renderer. */
export function overlayFrameReader(){
  let images:string[]=[];
  function expand(frame:Record<string,unknown>){
    if(frame.type==='connected'&&frame.active_delivery&&typeof frame.active_delivery==='object'){
      expand(frame.active_delivery as Record<string,unknown>);
      return;
    }
    if(frame.type!=='appearance'&&frame.type!=='live_delivery')return;
    if(frame.artwork_reset===true)images=[];
    if(Array.isArray(frame.artwork))images.push(...frame.artwork);
    const design=frame.type==='appearance'?frame.appearance:(frame.donation as {appearance?:unknown}|null)?.appearance;
    if(!design||typeof design!=='object')return;
    const appearance=design as {background_asset?:string|null;sticker_asset?:string|null;custom_assets?:string[]};
    function resolve(value:string){
      return value.startsWith('mymio-art:')?images[Number(value.slice(10))]:value;
    }
    if(appearance.background_asset)appearance.background_asset=resolve(appearance.background_asset)??null;
    if(appearance.sticker_asset)appearance.sticker_asset=resolve(appearance.sticker_asset)??null;
    if(Array.isArray(appearance.custom_assets))appearance.custom_assets=appearance.custom_assets.map(resolve).filter(Boolean);
  }
  return (data:string)=>{
    const frame=JSON.parse(data);
    expand(frame);
    return frame;
  };
}
