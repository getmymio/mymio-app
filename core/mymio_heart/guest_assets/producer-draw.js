'use strict';

globalThis.MymioDraw = (() => {
  const svgNS = 'http://www.w3.org/2000/svg';
  const colors = {yellow:'#ffda46',red:'#ff5b59',blue:'#64baff',green:'#65df9a',white:'#fff',black:'#171717'};

  function path(parent, shape, points, width, opacity) {
    const line = document.createElementNS(svgNS, 'polyline');
    line.setAttribute('points', points.map(({x,y}) => `${x},${y}`).join(' '));
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', colors[shape.color] || colors.yellow);
    line.setAttribute('stroke-width', width);
    line.setAttribute('stroke-opacity', opacity);
    line.setAttribute('stroke-linecap', 'round');
    line.setAttribute('stroke-linejoin', 'round');
    parent.append(line);
  }

  function renderStroke(parent, shape, w, h) {
    if (!shape?.points?.length) return;
    const points = shape.points.map(point => ({x:point.x * w, y:point.y * h}));
    const width = shape.width * (shape.tool === 'highlighter' ? 3 : 1);
    if (shape.tool !== 'arrow') {
      path(parent, shape, points, width, shape.tool === 'highlighter' ? '.4' : '1');
      return;
    }
    const start = points[0], end = points[points.length-1];
    const angle = Math.atan2(end.y-start.y,end.x-start.x), size = Math.max(width*3,24);
    path(parent, shape, [start,end], width, '1');
    path(parent, shape, [{x:end.x-size*Math.cos(angle-.55),y:end.y-size*Math.sin(angle-.55)},end,
      {x:end.x-size*Math.cos(angle+.55),y:end.y-size*Math.sin(angle+.55)}], width, '1');
  }

  function surface(svg, {pen, send}={}) {
    const layer = document.createElementNS(svgNS, 'g');
    const pending = document.createElementNS(svgNS, 'g');
    svg.append(layer,pending);
    svg.setAttribute('preserveAspectRatio','none');
    let current, pointer, width=1600, height=900, fingerprint='';

    function show(data) {
      const portrait = data.ratio === 'portrait';
      width = portrait ? 900 : 1600; height = portrait ? 1600 : 900;
      svg.setAttribute('viewBox',`0 0 ${width} ${height}`);
      svg.parentElement.classList.toggle('portrait',portrait);
      const marks = data.strokes || [];
      const signature = data.ratio + marks.map(mark => mark.id).join(',');
      if (fingerprint === signature) return;
      fingerprint = signature;
      layer.replaceChildren();
      for (const mark of marks) renderStroke(layer, mark, width, height);
    }

    if (!pen || !send) return {show};
    function point(event) {
      const box=svg.getBoundingClientRect();
      const clamp=value=>Math.round(10000*Math.max(0,Math.min(1,value)))/10000;
      return {x:clamp((event.clientX-box.left)/box.width),y:clamp((event.clientY-box.top)/box.height)};
    }
    svg.addEventListener('pointerdown', event => {
      if (current || event.button !== 0) return;
      pointer=event.pointerId;
      svg.setPointerCapture(pointer);
      current={...pen(),points:[point(event)]};
    });
    function extend(event) {
      if (!current || pointer!==event.pointerId) return;
      const next=point(event);
      const tail=current.points.at(-1);
      if (current.points.length < 96 && (Math.abs(tail.x-next.x)>.002 || Math.abs(tail.y-next.y)>.002))current.points.push(next);
      else if(current.points.length===96)current.points[95]=next;
      pending.replaceChildren();
      renderStroke(pending,current,width,height);
    }
    svg.addEventListener('pointermove',extend);
    svg.addEventListener('pointerup', event => {
      if (!current || event.pointerId!==pointer) return;
      extend(event);
      const mark=current;
      current=undefined;
      if(mark.points.length===1)mark.points.push({...mark.points[0],x:Math.min(1,mark.points[0].x+.001)});
      void Promise.resolve(send(mark)).finally(()=>pending.replaceChildren());
    });
    function cancel(){current=undefined;pending.replaceChildren();}
    svg.addEventListener('pointercancel',cancel);
    return {show,cancel};
  }

  function watch(read, accept, {delay=600,onError=()=>{}}={}) {
    let stop=false, timer;
    async function tick(){
      try{const data=await read();if(!stop&&data)accept(data);}
      catch(error){if(!stop)onError(error);}
      finally{if(!stop)timer=setTimeout(tick,delay);}
    }
    void tick();
    return ()=>{stop=true;clearTimeout(timer);};
  }

  return {surface,watch};
})();
