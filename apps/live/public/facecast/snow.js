(() => {
  'use strict';

  const densities = {off: 0, flurries: 35, snowfall: 75, blizzard: 135};
  const winds = {calm: 7, breeze: 32, gusts: 72};
  const layers = [
    {radius: 1.2, speed: 28, alpha: '.50'},
    {radius: 2.0, speed: 46, alpha: '.72'},
    {radius: 2.8, speed: 70, alpha: '.92'},
  ];
  const wrap = (position, span) => (position % span + span) % span;

  function create() {
    const flakes = Array.from({length: densities.blizzard}, () => ({
      x: Math.random(),
      y: Math.random(),
      size: .64 + Math.random() * .6,
      speed: .68 + Math.random() * .6,
      phase: Math.random() * Math.PI * 2,
    }));

    return (context, now, density, wind, look) => {
      const count = densities[density] || 0;
      if (!count) return;
      const {width, height} = context.canvas;
      const scale = Math.max(.35, height / 720);
      const margin = 5 * scale;
      const time = now / 1000;
      const drift = winds[wind] ?? winds.breeze;
      const gust = wind === 'gusts' ? 20 : 6;
      context.save();
      for (let depth = 0; depth < layers.length; depth++) {
        const layer = layers[depth];
        context.fillStyle = look?.colors?.[depth] || 'rgba(244,250,255,' + layer.alpha + ')';
        if (look) context.globalAlpha = Number(layer.alpha);
        context.beginPath();
        for (let index = depth; index < count; index += layers.length) {
          const flake = flakes[index];
          const sway = Math.sin(time * .8 + flake.phase) * gust;
          const x = wrap(flake.x * width + scale * (time * drift * flake.speed + sway), width + margin * 2) - margin;
          const y = wrap(flake.y * height + scale * time * layer.speed * flake.speed, height + margin * 2) - margin;
          const radius = layer.radius * flake.size * scale;
          if (look?.pixel) {
            const size=Math.max(2,Math.round(radius*1.7));
            context.rect(Math.round(x/size)*size,Math.round(y/size)*size,size,size);
          } else {
            context.moveTo(x + radius, y);
            context.arc(x, y, radius, 0, Math.PI * 2);
          }
        }
        context.fill();
      }
      context.restore();
    };
  }

  window.MymioFacecastSnow = Object.freeze({
    densities: Object.freeze(Object.keys(densities)),
    winds: Object.freeze(Object.keys(winds)),
    create,
  });
})();
