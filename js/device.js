// Which device is this? Every reading session is tagged with it, so the
// analysis can show your total across devices and how it splits between them.
import { uid } from './db.js';

const KEY = 'grantha.device';

// Fixed order = fixed colour per category (never re-assigned by rank).
export const DEVICE_TYPES = ['iPhone', 'Mac', 'iPad', 'Android phone', 'Android tablet', 'Windows PC', 'Linux / ChromeOS', 'Other'];
const COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
export const deviceColor = type => COLORS[Math.max(0, DEVICE_TYPES.indexOf(type))] || COLORS[7];

export function detectType() {
  const ua = navigator.userAgent || '';
  if (/iPhone|iPod/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Linux|CrOS/.test(ua)) return 'Linux / ChromeOS';
  return 'Other';
}

export function getDevice() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(KEY)); } catch { /* ignore */ }
  if (!d || !d.id) {
    const type = detectType();
    d = { id: uid(), type, name: type };
    localStorage.setItem(KEY, JSON.stringify(d));
  }
  return d;
}

export function setDevice(patch) {
  const d = { ...getDevice(), ...patch };
  localStorage.setItem(KEY, JSON.stringify(d));
  return d;
}
