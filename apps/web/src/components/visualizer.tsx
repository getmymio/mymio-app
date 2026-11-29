'use client';
import { useEffect, useRef, useState } from 'react';

export function useReducedMotion(preference: 'system' | 'reduced' | 'full' = 'system') {
  const [systemReduced, setSystemReduced] = useState(false);
  useEffect(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setSystemReduced(query.matches);
    update(); query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return preference === 'reduced' || (preference === 'system' && systemReduced);
}

export function Visualizer({ analyser, mode = 'bars', color = '#ef957f', idle = false, reducedMotion, artboardScale }: {
  analyser?: AnalyserNode | null; mode?: string; color?: string; idle?: boolean; reducedMotion?: boolean; artboardScale?:number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const systemReduced = useReducedMotion();
  const reduced = reducedMotion ?? systemReduced;
  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!element || !context) return;
    let frame = 0, previous = 0;
    const frequency = new Uint8Array(analyser?.frequencyBinCount ?? 128);
    const time = new Uint8Array(analyser?.fftSize ?? 256);
    let width=0,height=0,ratio=1;
    let ranges:{first:number;last:number}[]=[];
    const nyquist=(analyser?.context.sampleRate??48000)/2,high=Math.min(20000,nyquist);
    const draw = () => {
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      if (width <= 0 || height <= 0) return;
      if (mode!=='circle' && analyser && !idle) analyser.getByteFrequencyData(frequency);
      context.fillStyle = color; context.strokeStyle = color; context.lineWidth = 2;
      context.globalAlpha = idle ? 0.25 : 1;
      const band = (index: number) => {
        const {first,last}=ranges[index];
        let sum=0;
        for(let bin=first;bin<last;bin++)sum+=frequency[bin];
        return sum/Math.max(1,last-first)/255;
      };
      if (mode === 'circle') {
        let power = 0;
        if (analyser && !idle) { analyser.getByteTimeDomainData(time); for (const value of time) power += ((value - 128) / 128) ** 2; }
        const rms = Math.min(1, Math.sqrt(power / time.length) * 3);
        const radius = Math.min(width, height) * (0.23 + (reduced ? 0 : rms * 0.16));
        context.beginPath(); context.arc(width / 2, height / 2, radius, 0, Math.PI * 2); context.stroke();
        context.globalAlpha *= 0.12 + rms * 0.12; context.fill();
      } else if (mode === 'waveform') {
        // Frequency spectrum, rather than a time-domain oscilloscope.
        const count = 96, bottom = height - 17;
        context.globalAlpha *= 0.12; context.beginPath();
        for (let index = 0; index < 5; index++) { const at = width * index / 4; context.moveTo(at, 0); context.lineTo(at, bottom); }
        context.stroke(); context.globalAlpha = idle ? 0.25 : 1; context.beginPath();
        for (let index = 0; index < count; index++) {
          const x = width * index / (count - 1), y = bottom - band(index) * Math.max(1, bottom - 4);
          if (index === 0) context.moveTo(x, y); else context.lineTo(x, y);
        }
        context.stroke(); context.lineTo(width, bottom); context.lineTo(0, bottom); context.closePath();
        context.globalAlpha *= 0.15; context.fill(); context.globalAlpha = 0.65;
        context.font = '9px sans-serif'; context.textBaseline = 'bottom';
        context.fillText('20 Hz', 0, height); context.textAlign = 'right';
        context.fillText(`${Math.round(Math.min(20_000, (analyser?.context.sampleRate ?? 48_000) / 2) / 1000)} kHz`, width, height); context.textAlign = 'left';
      } else {
        const count = Math.max(12, Math.min(64, Math.floor(width / 6))), gap = 3, bar = Math.max(1, width / count - gap);
        for (let index = 0; index < count; index++) {
          const amplitude = band(index), barHeight = Math.max(2, amplitude * height * 0.9);
          context.beginPath(); context.roundRect(index * (bar + gap), (height - barHeight) / 2, bar, barHeight, 2); context.fill();
        }
      }
      context.globalAlpha = 1;
    };
    const animate = (timestamp: number) => {
      if (timestamp - previous >= (reduced ? 200 : 33)) { draw(); previous = timestamp; }
      frame = requestAnimationFrame(animate);
    };
    const measure=()=>{
      if(artboardScale!==undefined){
        width=element.clientWidth*artboardScale;height=element.clientHeight*artboardScale;
      }else{
        const rect=element.getBoundingClientRect();
        width=rect.width;height=rect.height;
      }
      ratio=Math.min(3,window.devicePixelRatio||1);
      const pixelsWide=Math.max(1,Math.round(width*ratio)),pixelsHigh=Math.max(1,Math.round(height*ratio));
      if(element.width!==pixelsWide)element.width=pixelsWide;
      if(element.height!==pixelsHigh)element.height=pixelsHigh;
      const count=mode==='circle'?0:mode==='waveform'?96:Math.max(12,Math.min(64,Math.floor(width/6)));
      // Bin boundaries change only with canvas geometry or sample rate.
      ranges=Array.from({length:count},(_,i)=>{
        const first=Math.floor(20*(high/20)**(i/count)/nyquist*frequency.length);
        const last=Math.min(frequency.length,Math.max(first+1,Math.ceil(20*(high/20)**((i+1)/count)/nyquist*frequency.length)));
        return {first,last};
      });
      draw();
    };
    const resize=new ResizeObserver(measure);resize.observe(element);
    measure();
    if (analyser && !idle) frame = requestAnimationFrame(animate);
    return () => { cancelAnimationFrame(frame); resize.disconnect(); };
  }, [analyser, mode, color, idle, reduced, artboardScale]);
  const label = mode === 'waveform' ? 'FFT frequency spectrum' : mode === 'circle' ? 'Pulsing audio circle' : 'Voice frequency bars';
  return <canvas ref={canvas} className="visualizer-canvas" role="img" aria-label={`${label}, ${analyser && !idle ? 'live audio' : 'at rest'}`} data-mode={mode}/>;
}
