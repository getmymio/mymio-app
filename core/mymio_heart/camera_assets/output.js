import {cameraLink} from './camera-link.js';

const video=document.getElementById('output');
const waiting=document.getElementById('waiting');
let lastFrame=0,lastTime=-1;
function showFrame(){lastFrame=performance.now();waiting.hidden=true;}
function watchFrame(){showFrame();video.requestVideoFrameCallback(watchFrame);}
if(video.requestVideoFrameCallback)video.requestVideoFrameCallback(watchFrame);
else video.addEventListener('timeupdate',()=>{if(lastTime!==video.currentTime){lastTime=video.currentTime;showFrame();}});
const watchdog=setInterval(()=>{if(performance.now()-lastFrame>1800)waiting.hidden=false;},400);
const relay=cameraLink('view',{onStream(stream){waiting.hidden=false;lastFrame=0;video.srcObject=stream;if(stream)void video.play().catch(()=>{});}});
window.addEventListener('pagehide',()=>{clearInterval(watchdog);relay.close();});
