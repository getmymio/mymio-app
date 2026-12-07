export const PIXEL_GRID = 128;

export function pixelSprite() {
  const data = Buffer.alloc(PIXEL_GRID * PIXEL_GRID * 4);

  function rect(x, y, width, height, color) {
    const rgb = Number.parseInt(color.slice(1), 16);
    const left = Math.max(0, x), right = Math.min(PIXEL_GRID, x + width);
    const top = Math.max(0, y), bottom = Math.min(PIXEL_GRID, y + height);
    for (let row = top; row < bottom; row++) {
      for (let column = left; column < right; column++) {
        const offset = (row * PIXEL_GRID + column) * 4;
        data[offset] = rgb >> 16;
        data[offset + 1] = rgb >> 8;
        data[offset + 2] = rgb;
        data[offset + 3] = 255;
      }
    }
  }

  function poly(points, color) {
    const rows = points.map(([, y]) => y);
    for (let y = Math.min(...rows); y < Math.max(...rows); y++) {
      const scan = y + .5;
      const intersections = [];
      for (let i = 0; i < points.length; i++) {
        const [x1, y1] = points[i];
        const [x2, y2] = points[(i + 1) % points.length];
        if ((y1 > scan) !== (y2 > scan)) {
          intersections.push(x1 + (scan - y1) * (x2 - x1) / (y2 - y1));
        }
      }
      intersections.sort((a, b) => a - b);
      for (let i = 0; i < intersections.length; i += 2) {
        const start = Math.ceil(intersections[i] - .5);
        rect(start, y, Math.ceil(intersections[i + 1] - .5) - start, 1, color);
      }
    }
  }

  function line(points, color, width = 1) {
    const radius = Math.floor(width / 2);
    for (let i = 1; i < points.length; i++) {
      let [x, y] = points[i - 1];
      const [endX, endY] = points[i];
      const dx = Math.abs(endX - x), dy = -Math.abs(endY - y);
      const stepX = Math.sign(endX - x), stepY = Math.sign(endY - y);
      let error = dx + dy;
      while (true) {
        rect(x - radius, y - radius, width, width, color);
        if (x === endX && y === endY) break;
        const step = 2 * error;
        if (step >= dy) { error += dy; x += stepX; }
        if (step <= dx) { error += dx; y += stepY; }
      }
    }
  }

  function tiles(x, y, rows, palette) {
    for (const [row, tiles] of rows.entries()) {
      for (const [column, tile] of [...tiles].entries()) {
        if (tile !== '.') rect(x + column, y + row, 1, 1, palette[tile]);
      }
    }
  }

  return { data, rect, poly, line, tiles };
}
