import L from 'leaflet';
import type { BusHeatPoint } from './bus-heatmap';

const SCALE = 0.5;
const RADIUS = 34; // CSS pixels; a visual neighborhood, not a walking-distance claim.
// Lift sparse service without letting dense regions obscure place names.
// The display curve is independent of hue and fixed across viewports.
const MAX_ALPHA = 0.36;
const DISPLAY_ALPHA = Array.from({ length: 256 }, (_, density) => {
  const body = ((density * 265) / (255 * (density + 10))) ** 0.6;
  return Math.round(255 * MAX_ALPHA * body * Math.min(1, density / 7));
});
const COLORS = [[14, 165, 233], [16, 185, 129], [250, 204, 21], [234, 88, 12], [220, 38, 38]];
const PALETTE = Array.from({ length: 256 }, (_, value) => {
  const position = (value / 255) ** 0.72 * (COLORS.length - 1);
  const index = Math.floor(position);
  return COLORS[index].map((channel, i) => Math.round(channel + (position - index) * ((COLORS[index + 1]?.[i] ?? channel) - channel)));
});

/** Paint a non-interactive heat surface below every bus line and stop layer. */
export function mountBusHeatmap(map: L.Map, points: readonly BusHeatPoint[], onVisibility: (visible: boolean) => void) {
  const canvas = L.DomUtil.create('canvas', 'bus-departure-heatmap leaflet-zoom-hide');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    onVisibility(false);
    return;
  }
  canvas.setAttribute('aria-hidden', 'true');
  Object.assign(canvas.style, { position: 'absolute', pointerEvents: 'none' });
  const pane = map.getPane('busHeat') ?? map.createPane('busHeat');
  pane.style.zIndex = '380';
  pane.style.pointerEvents = 'none';

  // Stamp a single cached feathered kernel; alpha compositing accumulates
  // nearby stops. Colorize the occupied rectangle on a half-resolution grid.
  const radius = RADIUS * SCALE;
  const kernel = document.createElement('canvas');
  kernel.width = kernel.height = radius * 2;
  const brush = kernel.getContext('2d');
  if (!brush) {
    onVisibility(false);
    return;
  }
  const fade = brush.createRadialGradient(radius, radius, 0, radius, radius, radius);
  fade.addColorStop(0, 'black');
  fade.addColorStop(0.35, 'rgba(0,0,0,0.58)');
  fade.addColorStop(0.65, 'rgba(0,0,0,0.18)');
  fade.addColorStop(0.85, 'rgba(0,0,0,0.035)');
  fade.addColorStop(1, 'transparent');
  brush.fillStyle = fade;
  brush.fillRect(0, 0, kernel.width, kernel.height);

  let frame: number | null = null;
  const draw = () => {
    frame = null;
    const size = map.getSize();
    const bounds = map.getBounds().pad(RADIUS / Math.min(size.x || 1, size.y || 1));
    const width = Math.ceil(size.x * SCALE);
    const height = Math.ceil(size.y * SCALE);
    let left = width, top = height, right = 0, bottom = 0;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    context.clearRect(0, 0, width, height);
    for (const { point, departures } of points) {
      if (!bounds.contains(point)) continue;
      const pixel = map.latLngToContainerPoint(point);
      const x = Math.round(pixel.x * SCALE), y = Math.round(pixel.y * SCALE);
      if (x + radius <= 0 || x - radius >= width || y + radius <= 0 || y - radius >= height) continue;
      // Leave room for many neighboring regions to overlap at province zoom.
      // A fixed scale keeps colors comparable while panning or filtering.
      context.globalAlpha = -Math.expm1(-departures / 55);
      context.drawImage(kernel, x - radius, y - radius);
      left = Math.min(left, Math.max(0, x - radius));
      top = Math.min(top, Math.max(0, y - radius));
      right = Math.max(right, Math.min(width, x + radius));
      bottom = Math.max(bottom, Math.min(height, y + radius));
    }
    const visible = left < right && top < bottom;
    onVisibility(visible);
    if (!visible) {
      canvas.remove();
      return;
    }
    context.globalAlpha = 1;
    const image = context.getImageData(left, top, right - left, bottom - top);
    for (let index = 0; index < image.data.length; index += 4) {
      const density = image.data[index + 3];
      if (!density) continue;
      const [red, green, blue] = PALETTE[density];
      image.data[index] = red;
      image.data[index + 1] = green;
      image.data[index + 2] = blue;
      image.data[index + 3] = DISPLAY_ALPHA[density];
    }
    context.putImageData(image, left, top);
    canvas.style.width = `${size.x}px`;
    canvas.style.height = `${size.y}px`;
    L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
    if (!canvas.parentNode) pane.append(canvas);
  };
  const queue = () => { if (frame === null) frame = window.requestAnimationFrame(draw); };
  map.on('moveend resize', queue);
  queue();
  return () => {
    map.off('moveend resize', queue);
    if (frame !== null) window.cancelAnimationFrame(frame);
    canvas.remove();
  };
}
