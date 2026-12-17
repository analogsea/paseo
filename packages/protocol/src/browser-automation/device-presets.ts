import { z } from "zod";

// CSS viewport dimensions shared by the Electron toolbar and the CLI.
export const BROWSER_DEVICE_PRESETS = {
  responsive: { name: "Responsive", width: null, height: null, kind: "responsive" },
  "iphone-se": { name: "iPhone SE", width: 375, height: 667, kind: "phone" },
  "iphone-14": { name: "iPhone 14", width: 390, height: 844, kind: "phone" },
  "iphone-14-pro-max": { name: "iPhone 14 Pro Max", width: 430, height: 932, kind: "phone" },
  "pixel-7": { name: "Pixel 7", width: 412, height: 915, kind: "phone" },
  "galaxy-s20": { name: "Galaxy S20", width: 360, height: 800, kind: "phone" },
  "ipad-mini": { name: "iPad Mini", width: 768, height: 1024, kind: "tablet" },
  "ipad-air": { name: "iPad Air", width: 820, height: 1180, kind: "tablet" },
  "ipad-pro-11": { name: 'iPad Pro 11"', width: 834, height: 1194, kind: "tablet" },
  "ipad-pro-12": { name: 'iPad Pro 12.9"', width: 1024, height: 1366, kind: "tablet" },
  "surface-pro": { name: "Surface Pro", width: 912, height: 1368, kind: "tablet" },
  laptop: { name: "Laptop", width: 1366, height: 768, kind: "desktop" },
  "desktop-1080": { name: "Desktop 1080p", width: 1920, height: 1080, kind: "desktop" },
  "desktop-1440": { name: "Desktop 1440p", width: 2560, height: 1440, kind: "desktop" },
} as const;

export const BrowserDevicePresetSchema = z.enum(
  Object.keys(BROWSER_DEVICE_PRESETS) as (keyof typeof BROWSER_DEVICE_PRESETS)[],
);
export type BrowserDevicePreset = z.infer<typeof BrowserDevicePresetSchema>;

export function browserDeviceViewport(preset: BrowserDevicePreset) {
  const { width, height } = BROWSER_DEVICE_PRESETS[preset];
  return width === null
    ? { mode: "responsive" as const }
    : { mode: "fixed" as const, width, height };
}
