const INK = '#101723';
const WHITE = '#f7fbff';
export const colors = ['#f7b66e', '#f18c9a', '#b0a5f5', '#66cef6', '#79d8a9', '#f8df78'];

export function safeColor(value, fallback='#85dab8') {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

export function label(ctx, value, x, y, width, height, {color=WHITE, size=22, weight=650, align='left'}={}) {
  ctx.save();
  ctx.font = `${weight} ${size}px system-ui, sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.fillText(String(value ?? '').slice(0, 150), x, y+height*.5, width);
  ctx.restore();
}

export function panel(ctx, left, top, width, height, radius=20, color='rgba(16,23,35,.92)', stroke='rgba(207,223,239,.25)') {
  ctx.beginPath();
  ctx.roundRect(left,top,width,height,Math.min(radius,width*.5,height*.5));
  ctx.fillStyle = color;
  ctx.fill();
  if(stroke){ctx.strokeStyle = stroke;ctx.lineWidth = 1.5;ctx.stroke();}
}

function polygon(ctx, n, radius, angle=-Math.PI*.5, inner=radius){
  const count = inner === radius ? n : n*2;
  ctx.beginPath();
  for(let i=0;i<count;i++){
    const a = angle + Math.PI*2*i/count, r = i%2 ? inner : radius;
    if(i)ctx.lineTo(Math.cos(a)*r,Math.sin(a)*r);
    else ctx.moveTo(Math.cos(a)*r,Math.sin(a)*r);
  }
  ctx.closePath();
}

function sphere(ctx, shade, radius=21){
  const light = ctx.createRadialGradient(-7,-9,1,0,0,radius*1.1);
  light.addColorStop(0,WHITE);light.addColorStop(.38,shade);light.addColorStop(1,INK);
  ctx.beginPath();ctx.arc(0,0,radius,0,Math.PI*2);ctx.fillStyle=light;ctx.fill();
}

function heart(ctx, accent){
  ctx.beginPath();ctx.moveTo(0,19);
  ctx.bezierCurveTo(-22,8,-27,-9,-14,-16);
  ctx.bezierCurveTo(-8,-20,-2,-17,0,-12);
  ctx.bezierCurveTo(4,-19,13,-20,19,-14);
  ctx.bezierCurveTo(30,-2,16,11,0,19);
  const fill=ctx.createLinearGradient(-9,-21,12,20);fill.addColorStop(0,'#fff2f6');fill.addColorStop(.38,accent);fill.addColorStop(1,'#99344f');
  ctx.fillStyle=fill;ctx.fill();ctx.strokeStyle='#62283b';ctx.lineWidth=1.5;ctx.stroke();
}

function coin(ctx, accent, side='star'){
  ctx.fillStyle='#7f4b22';ctx.beginPath();ctx.arc(2,2,21,0,Math.PI*2);ctx.fill();
  const gold=ctx.createLinearGradient(-18,-18,18,18);
  gold.addColorStop(0,'#fff3b9');gold.addColorStop(.35,accent);gold.addColorStop(1,'#a9622a');
  ctx.beginPath();ctx.arc(0,0,21,0,Math.PI*2);ctx.fillStyle=gold;ctx.fill();
  ctx.beginPath();ctx.arc(0,0,16,0,Math.PI*2);ctx.lineWidth=1;ctx.strokeStyle='#935b29';ctx.stroke();
  ctx.fillStyle='#73431d';
  if(side==='star'){polygon(ctx,5,11,-Math.PI/2,5);ctx.fill();}
  else label(ctx,side,0,-14,27,28,{color:'#73431d',size:18,weight:800,align:'center'});
}

function snowball(ctx){
  sphere(ctx,'#c4edff');
  ctx.fillStyle='rgba(37,111,145,.18)';
  for(const [x,y,r] of [[4,5,3],[-6,10,2],[12,-3,2],[-13,0,1.5],[0,15,1.6],[-1,-3,1.2]]){
    ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);ctx.fill();
  }
}

function tomato(ctx){
  sphere(ctx,'#ef5d50');
  ctx.save();ctx.translate(0,-13);ctx.rotate(.26);
  polygon(ctx,5,8,-Math.PI*.5,2.7);ctx.fillStyle='#568c58';ctx.fill();ctx.restore();
}

function egg(ctx) {
  ctx.beginPath();ctx.moveTo(0,-24);
  ctx.bezierCurveTo(10,-24,19,-5,19,6);ctx.bezierCurveTo(19,24,-19,27,-19,6);
  ctx.bezierCurveTo(-19,-5,-10,-24,0,-24);
  const cream=ctx.createLinearGradient(-14,-15,19,17);
  cream.addColorStop(0,'#fffbdf');cream.addColorStop(.47,'#f9dca0');cream.addColorStop(1,'#c28859');
  ctx.fillStyle=cream;ctx.fill();ctx.strokeStyle='#994d29';ctx.lineWidth=1.3;ctx.stroke();
}

function balloon(ctx,color){
  ctx.beginPath();ctx.moveTo(-1,15);ctx.bezierCurveTo(-1,23,9,21,3,29);
  ctx.lineWidth=1.15;ctx.strokeStyle='rgba(237,245,255,.86)';ctx.stroke();
  ctx.beginPath();ctx.moveTo(0,17);ctx.bezierCurveTo(-21,13,-25,-20,-4,-23);
  ctx.bezierCurveTo(19,-26,28,-5,12,10);ctx.quadraticCurveTo(6,16,0,17);
  const light=ctx.createRadialGradient(-10,-15,1,2,1,32);
  light.addColorStop(0,'#fff5fa');light.addColorStop(.24,color);light.addColorStop(1,'#272233');
  ctx.fillStyle=light;ctx.fill();ctx.strokeStyle='rgba(255,255,255,.45)';ctx.stroke();
  ctx.beginPath();ctx.moveTo(0,15);ctx.lineTo(6,21);ctx.lineTo(-4,20);ctx.closePath();ctx.fill();
}

export function prop(ctx, name, x, y, radius, rotation=0, color='#ef7f9e', side) {
  ctx.save();ctx.translate(x,y);ctx.rotate(rotation);ctx.scale(radius/23,radius/23);
  switch(name){
    case 'snowball': snowball(ctx);break;
    case 'tomato': tomato(ctx);break;
    case 'egg': egg(ctx);break;
    case 'balloon': balloon(ctx,safeColor(color,'#ef8ba3'));break;
    case 'coin': coin(ctx, safeColor(color,'#ffd078'),side);break;
    case 'star':
      polygon(ctx,5,23,-Math.PI/2,11);ctx.lineWidth=2.5;ctx.fillStyle=safeColor(color,'#f6c35b');ctx.strokeStyle='#922e32';ctx.fill();ctx.stroke();break;
    case 'heart': heart(ctx,safeColor(color,'#f689a5'));break;
    case 'spark':
      polygon(ctx,4,20,-Math.PI/2,6);ctx.fillStyle=safeColor(color);ctx.fill();break;
    case 'confetti':
      panel(ctx,-15,-5,30,10,3,safeColor(color),null);break;
    default: sphere(ctx,safeColor(color,'#76d7b5'));
  }
  ctx.restore();
}

function initials(value) {
  const words=(String(value||'?').trim()||'?').split(/\s+/u);
  return words.length>1?(Array.from(words[0])[0]+Array.from(words[1])[0]).toUpperCase():Array.from(words[0]).slice(0,2).join('').toUpperCase();
}

export function card(ctx, box, {title='Viewer', subtitle='', color='#85dab8', icon='', image}={}) {
  const {x,y,w,h}=box;
  const left=x-w*.5,top=y-h*.5;
  panel(ctx,left,top,w,h,Math.min(h*.23,22));
  const marker=Math.max(12,h*.265), mx=left+h*.48,my=y;
  ctx.save();ctx.beginPath();ctx.arc(mx,my,marker,0,2*Math.PI);ctx.clip();
  if(image?.width&&image?.height){
    const min=Math.min(image.width,image.height);
    ctx.drawImage(image,(image.width-min)*.5,(image.height-min)*.5,min,min,mx-marker,my-marker,marker*2,marker*2);
  }else{
    ctx.fillStyle=color;ctx.fillRect(mx-marker,my-marker,marker*2,marker*2);
    label(ctx,icon||initials(title),mx,my-marker,marker*1.65,marker*2,{color:INK,size:marker*.9,weight:850,align:'center'});
  }
  ctx.restore();
  const tx=left+h*.86,space=Math.max(1,w-h*.99);
  label(ctx,title,tx,top+(subtitle?h*.13:h*.31),space,h*.34,{size:Math.max(12,h*.3),weight:740});
  if(subtitle)label(ctx,subtitle,tx,top+h*.53,space,h*.27,{size:Math.max(10,h*.19),color:'#bac8d5',weight:540});
}

export function wheel(ctx,x,y,radius,labels,angle){
  ctx.save();ctx.translate(x,y);ctx.rotate(angle);
  const step=Math.PI*2/labels.length;
  for(const [i,name] of labels.entries()){
    const start=i*step-Math.PI*.5,finish=start+step,middle=(start+finish)/2;
    ctx.beginPath();ctx.moveTo(0,0);ctx.arc(0,0,radius,start,finish);ctx.closePath();
    ctx.fillStyle=colors[i%colors.length];ctx.fill();ctx.strokeStyle=INK;ctx.lineWidth=2;ctx.stroke();
    ctx.save();ctx.rotate(middle);
    label(ctx,name,radius*.61,-radius*.1,radius*.54,radius*.2,{color:INK,size:Math.max(12,radius*.115),weight:780,align:'center'});
    ctx.restore();
  }
  ctx.restore();
  ctx.save();ctx.translate(x,y);
  ctx.lineWidth=5;ctx.strokeStyle='#f7f2dc';ctx.beginPath();ctx.arc(0,0,radius,0,Math.PI*2);ctx.stroke();
  ctx.fillStyle=WHITE;ctx.beginPath();ctx.moveTo(-10,-radius-15);ctx.lineTo(10,-radius-15);ctx.lineTo(0,-radius+13);ctx.closePath();ctx.fill();
  ctx.beginPath();ctx.arc(0,0,radius*.1,0,Math.PI*2);ctx.fill();ctx.restore();
}

// Six projected faces, clipped textured triangles, and depth-sorted lighting.
const UNIT_VERTICES=[[-1,-1,-1],[1,-1,-1],[1,1,-1],[-1,1,-1],[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]];
const CUBE_FACES=[[0,1,2,3],[5,4,7,6],[4,0,3,7],[1,5,6,2],[4,5,1,0],[3,2,6,7]];

function texturedTriangle(ctx, texture, points, uv){
  const w=texture.videoWidth||texture.width,h=texture.videoHeight||texture.height;
  if(!(w>0&&h>0))return;
  const [[x0,y0],[x1,y1],[x2,y2]]=points, [[u0,v0],[u1,v1],[u2,v2]]=uv;
  const denominator=u0*(v1-v2)+u1*(v2-v0)+u2*(v0-v1);
  const ax=(x0*(v1-v2)+x1*(v2-v0)+x2*(v0-v1))/denominator;
  const ay=(y0*(v1-v2)+y1*(v2-v0)+y2*(v0-v1))/denominator;
  const bx=(x0*(u2-u1)+x1*(u0-u2)+x2*(u1-u0))/denominator;
  const by=(y0*(u2-u1)+y1*(u0-u2)+y2*(u1-u0))/denominator;
  const cx=x0-ax*u0-bx*v0,cy=y0-ay*u0-by*v0;
  ctx.save();ctx.beginPath();ctx.moveTo(x0,y0);ctx.lineTo(x1,y1);ctx.lineTo(x2,y2);ctx.closePath();ctx.clip();
  ctx.transform(ax/w,ay/w,bx/h,by/h,cx,cy);ctx.drawImage(texture,0,0);ctx.restore();
}

export function cube(ctx, x, y, radius, angle, accent, texture, shape='cube') {
  const tilt=.38,co=Math.cos(angle),si=Math.sin(angle),ct=Math.cos(tilt),st=Math.sin(tilt);
  const [wx,wy,wz]=shape==='screen'?[1.45,.9,.24]:shape==='card'?[1.23,.78,.12]:[1,1,1];
  const projection=UNIT_VERTICES.map(([ux,uy,uz])=>{
    const vx=ux*wx,vy=uy*wy,vz=uz*wz;
    const tx=vx*co+vz*si,zz=vz*co-vx*si;
    const ty=vy*ct-zz*st,tz=vy*st+zz*ct;
    const scale=radius*2/(4.5-tz);
    return [x+tx*scale,y+ty*scale,tz];
  });
  const visible=CUBE_FACES.map((indices,side)=>({indices,side,depth:indices.reduce((n,i)=>n+projection[i][2],0)}))
    .filter(({indices:[a,b,c]})=>{
      const [x0,y0]=projection[a],[x1,y1]=projection[b],[x2,y2]=projection[c];
      return (x1-x0)*(y2-y0)-(y1-y0)*(x2-x0)<0;
    }).sort((a,b)=>a.depth-b.depth);
  for(const {indices,side} of visible){
    const points=indices.map(i=>projection[i]);
    const face=()=>{
      ctx.beginPath();points.forEach(([px,py],i)=>i?ctx.lineTo(px,py):ctx.moveTo(px,py));ctx.closePath();
    };
    face();
    ctx.fillStyle=accent;ctx.fill();
    if(texture&&(side===1||shape==='crate')){
      texturedTriangle(ctx,texture,[points[0],points[1],points[2]],[[1,0],[0,0],[0,1]]);
      texturedTriangle(ctx,texture,[points[0],points[2],points[3]],[[1,0],[0,1],[1,1]]);
      face();
    }
    if(side!==1){
      ctx.fillStyle=['rgba(255,255,255,.10)','transparent','rgba(0,0,0,.26)','rgba(0,0,0,.38)','rgba(255,255,255,.42)','rgba(0,0,0,.58)'][side];ctx.fill();
    }
    ctx.lineWidth=2;ctx.strokeStyle='rgba(242,253,255,.55)';ctx.stroke();
  }
}

export function spinningCoin(ctx,x,y,radius,angle,color){
  const width=Math.max(.055,Math.abs(Math.cos(angle))),thickness=Math.sin(angle)*radius*.13;
  ctx.save();ctx.translate(x,y);ctx.rotate(.11);ctx.scale(1,.82);
  ctx.fillStyle='#94572d';ctx.beginPath();ctx.ellipse(thickness,0,radius*width,radius,0,0,Math.PI*2);ctx.fill();
  ctx.scale(width*radius/21,radius/21);coin(ctx,color);ctx.restore();
}

export function screenArt(canvas, video){
  const draw=canvas.getContext('2d');
  const w=canvas.width,h=canvas.height;
  draw.fillStyle='#28313e';draw.fillRect(0,0,w,h);
  panel(draw,10,10,w-20,h-20,17,'#131b24','#738a9b');
  const left=20,top=17,width=w-40,height=h-47;
  draw.save();draw.beginPath();draw.roundRect(left,top,width,height,11);draw.clip();
  if(video?.videoWidth&&video?.videoHeight){
    const scale=Math.max(width/video.videoWidth,height/video.videoHeight);
    const sw=width/scale,sh=height/scale;
    draw.drawImage(video,(video.videoWidth-sw)*.5,(video.videoHeight-sh)*.5,sw,sh,left,top,width,height);
  }else{
    const beam=draw.createLinearGradient(left,top,left+width,top+height);
    beam.addColorStop(0,'#234655');beam.addColorStop(1,'#101d2b');draw.fillStyle=beam;draw.fillRect(left,top,width,height);
    draw.fillStyle='rgba(139,218,198,.18)';
    for(let y=top+4;y<top+height;y+=5)draw.fillRect(left,y,width,1);
    label(draw,'Mymio camera',w/2,top+height*.3,width*.85,height*.4,{align:'center',color:'#acf0de',size:19});
  }
  draw.restore();
  for(let x=25;x<87;x+=12){draw.fillStyle='#738a9b';draw.fillRect(x,h-21,7,3);}
  draw.fillStyle=video?.videoWidth?'#8fe3bd':'#e5ad68';draw.beginPath();draw.arc(w-34,h-21,3,0,Math.PI*2);draw.fill();
  return canvas;
}

export function crateArt(ctx, color){
  ctx.fillStyle='#7a4e36';ctx.fillRect(0,0,128,128);
  for(let i=0;i<5;i++){
    ctx.fillStyle=['#a4744c','#927150','#b78b59','#a6744e','#9b7156'][i];ctx.fillRect(6+i*24,4,22,122);
    ctx.strokeStyle='rgba(69,38,33,.28)';ctx.lineWidth=1.2;
    for(let j=0;j<3;j++){
      ctx.beginPath();ctx.moveTo(10+i*24+j*5,4);ctx.bezierCurveTo(20+i*24+j*3,29,6+i*24+j*7,89,13+i*24+j*6,126);ctx.stroke();
    }
  }
  ctx.strokeStyle='#674334';ctx.lineWidth=15;ctx.strokeRect(8,8,112,112);
  ctx.lineWidth=18;ctx.beginPath();ctx.moveTo(12,14);ctx.lineTo(115,116);ctx.stroke();
  ctx.lineWidth=10;ctx.strokeStyle=color;ctx.beginPath();ctx.moveTo(19,21);ctx.lineTo(108,110);ctx.stroke();
  ctx.fillStyle='#cac3b0';
  for(const [x,y] of [[8,8],[120,8],[8,120],[120,120],[17,19],[111,112]]){
    ctx.beginPath();ctx.arc(x,y,2.4,0,Math.PI*2);ctx.fill();
  }
}
