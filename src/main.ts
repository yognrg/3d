import { PinField } from './pin-field';

const hero = document.querySelector<HTMLElement>('#hero')!;
const canvas = document.querySelector<HTMLCanvasElement>('#scene')!;
const wave = document.querySelector<HTMLButtonElement>('#wave')!;

try {
  const field = new PinField(canvas, hero);
  wave.addEventListener('click', () => field.wave());
} catch (error) {
  // No WebGL: the headline still stands on the flat ground colour.
  console.warn('3D scene unavailable', error);
  canvas.remove();
  wave.remove();
}
