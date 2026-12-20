import {cameraLink} from './camera-link.js';

const $=id=>document.getElementById(id);
const canvas=$('program'), raw=$('raw');
const ctx=canvas.getContext('2d',{alpha:false});
const foreground=document.createElement('canvas');
const fg=foreground.getContext('2d');
const mask=document.createElement('canvas');
const maskContext=mask.getContext('2d');
const size={eco:[854,480,24,8],balanced:[1280,720,30,12],detail:[1920,1080,30,15]};
const presets={natural:[100,100,100],lowlight:[125,96,108],cool:[103,111,78],contrast:[104,126,118]};
const settingIds=['device','quality','look','mode','color','blur','mirror','frame','protect','light','contrast','saturation','zoom','fallback'];
const storageKey='mymio-camera-studio-v1';
let stream, reader, frameID, publisher, program, photo, engine, maskImage;
let requestedFrame, lastInput=0, lastDraw=0, lastMask=0, maskDue=0, target=null, center=null;
let loading=false, segmentError=false, sharing=false, paused=false, acceptedFrames=0, procMs=0, lastStats=performance.now();
let sourceId=0, imageId=0, saved={};

function readSettings(){return Object.fromEntries(settingIds.map(id=>[id,$(id).type==='checkbox'?$(id).checked:$(id).value]));}
function apply(values){
  for(const id of settingIds){
    const element=$(id), value=values?.[id];
    if(element.type==='checkbox'){if(typeof value==='boolean')element.checked=value;}
    else if(typeof value==='string'&&id!=='device'&&(element.tagName!=='SELECT'||[...element.options].some(option=>option.value===value)))element.value=value;
  }
}
function storage(){try{localStorage.setItem(storageKey,JSON.stringify({settings:readSettings(),looks:saved}));}catch{}}
try{
  const installed=JSON.parse(localStorage.getItem(storageKey)??'{}');
  apply(installed.settings);
  if(installed.looks&&typeof installed.looks==='object')saved=Object.fromEntries(Object.entries(installed.looks).slice(0,20));
}catch{}
function renderLooks(selected=''){
  $('look-library').replaceChildren(new Option('Choose a saved look',''),...Object.keys(saved).map(name=>new Option(name,name)));
  $('look-library').value=selected;
  $('remove').disabled=!selected;
}
function status(value){if($('status').textContent!==value)$('status').textContent=value;}
function controls(){
  $('camera-start').disabled=loading||Boolean(stream);
  $('device').disabled=Boolean(stream)||loading;
  $('share').disabled=!stream||!window.RTCPeerConnection||!canvas.captureStream;
  $('share').textContent=publisher?'Stop sharing':'Share processed camera';
  $('pause').disabled=!stream;
  $('pause').textContent=paused?'Resume camera':'Show holding card';
  $('stop').disabled=!stream&&!loading;
  $('live-badge').hidden=!sharing;
  $('live-badge').textContent=paused?'Sharing holding card':'Sharing with OBS';
}

function resize(){
  const [w,h]=size[$('quality').value];
  if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
  foreground.width=w;foreground.height=h;
  center=null;
}
function holding(title,detail){
  const {width:w,height:h}=canvas;
  ctx.fillStyle='#131823';ctx.fillRect(0,0,w,h);
  ctx.fillStyle='#85d9b1';ctx.fillRect(w*.44,h*.39,w*.12,Math.max(3,h*.006));
  ctx.fillStyle='#eef2f6';ctx.textAlign='center';ctx.font=`600 ${h*.061}px system-ui`;
  ctx.fillText(title,w*.5,h*.51,w*.88);
  ctx.fillStyle='#adb8c8';ctx.font=`${h*.031}px system-ui`;ctx.fillText(detail,w*.5,h*.58,w*.84);
  requestedFrame?.requestFrame();
}
function fallback(message){
  holding($('fallback').value.trim()||'We’ll be right back','Camera on standby');
  status(message);
}
function updateOptions(){
  const mode=$('mode').value;
  $('background-settings').hidden=mode==='original'||mode==='green';
  $('color-field').hidden=mode!=='solid';$('photo-field').hidden=mode!=='photo';$('blur-field').hidden=mode!=='blur';
  for(const id of ['light','contrast','saturation','zoom'])$(`${id}-value`).value=`${$(id).value}%`;
  if(stream&&needsMask()&&!engine&&!segmentError)void loadMask();
  storage();
}
function needsMask(){return $('protect').checked||$('frame').checked||$('mode').value!=='original';}
async function loadMask(){
  if(engine)return engine;
  if(loadMask.pending)return loadMask.pending;
  loadMask.pending=(async()=>{
    const base=new URL('./',import.meta.url).href;
    const {ImageSegmenter}=await import('./vision_bundle.mjs');
    engine=await ImageSegmenter.createFromOptions({wasmLoaderPath:base+'vision_wasm_internal.js',wasmBinaryPath:base+'vision_wasm_internal.wasm'},{
      baseOptions:{modelAssetPath:base+'selfie_segmenter.tflite',delegate:'CPU'},runningMode:'VIDEO',outputConfidenceMasks:true,outputCategoryMask:false});
    return engine;
  })();
  try{return await loadMask.pending;}catch{segmentError=true;return null;}finally{loadMask.pending=null;}
}
function segment(now,rate){
  if(!engine||now<maskDue)return;
  const started=performance.now();
  try{
    engine.segmentForVideo(raw,now, result=>{
      const matte=result.confidenceMasks?.at(-1);
      if(!matte){target=null;return;}
      const {width:w,height:h}=matte,values=matte.getAsFloat32Array();
      if(mask.width!==w||mask.height!==h||!maskImage){mask.width=w;mask.height=h;maskImage=maskContext.createImageData(w,h);}
      let mass=0,sumX=0,sumY=0;
      for(let y=0;y<h;y++)for(let x=0;x<w;x++){
        const i=y*w+x;
        const confidence=Math.max(0,Math.min(1,(values[i]-.36)/.38));
        maskImage.data[i*4+3]=255*confidence*confidence*(3-2*confidence);
        if(confidence>.72){mass++;sumX+=x;sumY+=y;}
      }
      maskContext.putImageData(maskImage,0,0);
      target=mass>w*h*.015&&mass<w*h*.985?{x:sumX/mass/w,y:sumY/mass/h}:null;
      lastMask=now;
    });
    procMs=.85*procMs+.15*(performance.now()-started);
  }catch{segmentError=true;engine.close();engine=null;target=null;}
  maskDue=now+Math.max(1000/rate,(performance.now()-started)*2.6);
}

function cameraView(now){
  const w=raw.videoWidth,h=raw.videoHeight;
  const aspect=canvas.width/canvas.height;
  const tracking=$('frame').checked&&target&&now-lastMask<700;
  const zoom=Math.max(Number($('zoom').value)/100,tracking?1.15:1);
  const width=Math.min(w,h*aspect)/zoom,height=width/aspect;
  const x=tracking?target.x:.5,y=tracking?target.y-.03:.5;
  center??={x:.5,y:.5};
  center.x+=(x-center.x)*.085;center.y+=(y-center.y)*.085;
  return {x:Math.max(0,Math.min(w-width,center.x*w-width/2)),y:Math.max(0,Math.min(h-height,center.y*h-height/2)),width,height};
}
function paint(context,source,rect,flip=false,filter='none'){
  context.save();
  if(flip){context.translate(canvas.width,0);context.scale(-1,1);}
  context.filter=filter;
  context.drawImage(source,rect.x,rect.y,rect.width,rect.height,0,0,canvas.width,canvas.height);
  context.restore();
}
function draw(now){
  if(!stream||paused||!raw.videoWidth)return;
  const [,,fps,rate]=size[$('quality').value];
  if(now-lastDraw<1000/fps-2)return;
  lastDraw=now;acceptedFrames++;
  const mode=$('mode').value,required=mode!=='original'||$('protect').checked;
  if(needsMask())segment(now,rate);
  if(required&&(!target||now-lastMask>=700)){
    fallback(segmentError?'Background processing is unavailable. Showing the holding card.':engine?'No subject found. Showing the holding card.':'Preparing background processing…');return;
  }
  if(mode==='photo'&&!photo){fallback('Choose a background image. Showing the holding card.');return;}
  const crop=cameraView(now),flip=$('mirror').checked;
  const color=`brightness(${$('light').value}%) contrast(${$('contrast').value}%) saturate(${$('saturation').value}%)`;
  if(mode==='original')paint(ctx,raw,crop,flip,color);
  else{
    if(mode==='blur'){
      ctx.fillStyle='#161b25';ctx.fillRect(0,0,canvas.width,canvas.height);
      paint(ctx,raw,crop,flip,`blur(${$('blur').value}px) ${color}`);
    }else if(mode==='photo'){
      const w=Math.min(photo.width,photo.height*canvas.width/canvas.height),h=w*canvas.height/canvas.width;
      paint(ctx,photo,{x:(photo.width-w)/2,y:(photo.height-h)/2,width:w,height:h});
    }else{
      ctx.fillStyle=mode==='green'?'#00ff00':$('color').value;ctx.fillRect(0,0,canvas.width,canvas.height);
    }
    fg.clearRect(0,0,foreground.width,foreground.height);
    paint(fg,raw,crop,flip,color);
    fg.globalCompositeOperation='destination-in';
    const fx=mask.width/raw.videoWidth,fy=mask.height/raw.videoHeight;
    paint(fg,mask,{x:crop.x*fx,y:crop.y*fy,width:crop.width*fx,height:crop.height*fy},flip);
    fg.globalCompositeOperation='source-over';
    ctx.drawImage(foreground,0,0);
  }
  requestedFrame?.requestFrame();
  status(sharing?'Sharing the processed camera with OBS.':publisher?'Connecting the camera to OBS…':'Private preview. Share the processed camera when you’re ready.');
}
function attachFrames(track,id){
  const accept=()=>{const now=performance.now();lastInput=now;draw(now);};
  function fromVideo(){
    if(id!==sourceId)return;
    if(raw.requestVideoFrameCallback)frameID=raw.requestVideoFrameCallback(()=>{accept();fromVideo();});
    else{
      let last=-1;
      frameID=setInterval(()=>{if(raw.currentTime!==last&&raw.readyState>=2){last=raw.currentTime;accept();}},32);
    }
  }
  if(!window.MediaStreamTrackProcessor){fromVideo();return;}
  try{reader=new MediaStreamTrackProcessor({track,maxBufferSize:1}).readable.getReader();}
  catch{fromVideo();return;}
  const ownReader=reader;
  void (async()=>{
    try{
      while(id===sourceId){
        const input=await ownReader.read();
        if(input.done)break;
        input.value.close();
        if(id===sourceId)accept();
      }
    }catch{if(id===sourceId)fromVideo();}
    finally{ownReader.releaseLock();}
  })();
}
async function enumerate(){
  const devices=await navigator.mediaDevices.enumerateDevices(),current=stream?.getVideoTracks()[0].getSettings().deviceId??$('device').value;
  $('device').replaceChildren(new Option('System default',''),...devices.filter(row=>row.kind==='videoinput'&&row.deviceId).map((row,index)=>new Option(row.label||`Camera ${index+1}`,row.deviceId)));
  if([...$('device').options].some(option=>option.value===current))$('device').value=current;
}
async function start(){
  if(!navigator.mediaDevices?.getUserMedia){status('Use Camera studio on localhost in a browser that supports camera access.');return;}
  const id=++sourceId;
  loading=true;controls();status('Waiting for camera permission…');
  try{
    resize();
    const [w,h,fps]=size[$('quality').value],deviceId=$('device').value;
    const selected=await navigator.mediaDevices.getUserMedia({audio:false,video:{width:{ideal:w},height:{ideal:h},frameRate:{ideal:fps,max:30},...(deviceId?{deviceId:{exact:deviceId}}:{})}});
    if(id!==sourceId){selected.getTracks().forEach(track=>track.stop());return;}
    stream=selected;raw.srcObject=stream;
    await raw.play();
    if(id!==sourceId)return;
    lastInput=performance.now();lastMask=0;lastDraw=0;maskDue=0;target=null;segmentError=false;
    const track=stream.getVideoTracks()[0];
    track.addEventListener('ended',()=>{if(id===sourceId)stop('Camera disconnected. Reconnect it and start a new private preview.');});
    attachFrames(track,id);
    void enumerate().catch(()=>{});
    if(needsMask())void loadMask();
  }catch(error){
    if(id===sourceId)stop(error?.name==='NotAllowedError'?'Camera access was blocked. Allow camera access in this browser and try again.':'Could not open this camera. Close other apps using it or choose another device.');
  }finally{if(id===sourceId){loading=false;controls();}}
}
function stopSharing(){
  publisher?.close();publisher=null;sharing=false;
  program?.getTracks().forEach(track=>track.stop());program=null;requestedFrame=null;
  controls();
}
function stop(message='Camera off. Start a private preview to check the result.'){
  ++sourceId;loading=false;paused=false;
  stopSharing();
  if(reader){void reader.cancel().catch(()=>{});reader=null;}
  if(raw.cancelVideoFrameCallback)raw.cancelVideoFrameCallback(frameID);
  if(frameID!=null)clearInterval(frameID);
  frameID=null;
  stream?.getTracks().forEach(track=>track.stop());stream=null;raw.srcObject=null;
  holding('Camera off','Start a private preview');status(message);controls();
}

$('camera-start').onclick=()=>void start();$('stop').onclick=()=>stop();
$('share').onclick=()=>{
  if(publisher){stopSharing();status('Camera is private. Sharing with OBS stopped.');return;}
  try{
    program=canvas.captureStream(0);
    requestedFrame=program.getVideoTracks()[0];
    if(!requestedFrame?.requestFrame){program.getTracks().forEach(track=>track.stop());program=canvas.captureStream(size[$('quality').value][2]);requestedFrame=null;}
    publisher=cameraLink('publish',{stream:program,onReady:()=>{sharing=true;controls();},onStatus:status,onClosed:stopSharing});
    status('Connecting the camera to OBS…');controls();
    requestedFrame?.requestFrame();
  }catch{stopSharing();status('The processed camera could not be shared in this browser.');}
};
$('pause').onclick=()=>{
  paused=!paused;
  if(paused)fallback('Holding card is active.');
  controls();
};
$('photo').onchange=async()=>{
  const id=++imageId,file=$('photo').files?.[0];
  try{
    if(!file||file.size>8_000_000||!['image/png','image/jpeg','image/webp'].includes(file.type))throw new Error();
    const next=await createImageBitmap(file,{resizeWidth:1920,resizeQuality:'high'});
    if(id!==imageId){next.close();return;}
    photo?.close();photo=next;
  }catch{if(id===imageId){photo?.close();photo=null;status('Choose a PNG, JPEG or WebP image smaller than 8 MB.');}}
};
for(const id of settingIds)$(id).addEventListener('input',()=>{
  if(id==='quality')resize();
  if(id==='look')for(const [index,key] of ['light','contrast','saturation'].entries())$(key).value=presets[$('look').value][index];
  if(id==='fallback'&&paused)fallback('Holding card is active.');
  updateOptions();
});
$('look-library').onchange=()=>{
  const name=$('look-library').value;
  if(name){apply(saved[name]);resize();updateOptions();$('look-name').value=name;}
  $('remove').disabled=!name;
};
$('save').onclick=()=>{
  const name=$('look-name').value.trim();
  if(!name||(!Object.hasOwn(saved,name)&&Object.keys(saved).length>=20)){status('Enter a name for this look. You can keep up to 20 saved looks.');return;}
  saved={...saved,[name]:readSettings()};renderLooks(name);storage();status('Camera look saved in this browser.');
};
$('remove').onclick=()=>{delete saved[$('look-library').value];renderLooks();storage();};
$('output-url').value=new URL('../output/',import.meta.url).href;
$('copy').onclick=async()=>{
  try{await navigator.clipboard.writeText($('output-url').value);$('copy').textContent='Copied';setTimeout(()=>$('copy').textContent='Copy URL',1500);}
  catch{$('output-url').select();}
};
const monitor=setInterval(()=>{
  const now=performance.now();
  if(stream&&!paused&&now-lastInput>1400)fallback('Camera stopped sending frames. Showing the holding card.');
  $('performance').textContent=stream?`${canvas.width} × ${canvas.height} · ${Math.round(acceptedFrames*1000/(now-lastStats))} FPS processed${engine&&needsMask()?` · ${procMs.toFixed(0)} ms for background tracking`:''}.`:'Camera processing is idle.';
  acceptedFrames=0;lastStats=now;
},800);
window.addEventListener('pagehide',()=>{clearInterval(monitor);stop();photo?.close();engine?.close();});
if(navigator.mediaDevices)void enumerate().catch(()=>{});
resize();renderLooks();updateOptions();controls();holding('Camera off','Start a private preview');
