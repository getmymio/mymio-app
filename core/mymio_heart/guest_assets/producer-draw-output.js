'use strict';

const output = MymioDraw.surface(document.getElementById('drawing'));
MymioDraw.watch(async () => {
  const response=await fetch('/api/production/draw/output/state',{cache:'no-store',signal:AbortSignal.timeout(1800)});
  if(!response.ok)throw new Error('Screen Draw could not connect');
  return response.json();
},value=>output.show(value),{delay:420,onError:()=>output.show({strokes:[]})});
