import { expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import app from "../app.json";

mock.module("react-native", () => ({ StyleSheet: { hairlineWidth: 1 } }));
const { darkColors, lightColors } = await import("../src/theme");

// The launch screen fades into the app, so a different background shows as a flash.
test("launch screen backgrounds match the app's", () => {
  const entry = app.expo.plugins.find((plugin) => plugin[0] === "expo-splash-screen");
  const splash = entry?.[1] as { image: string; backgroundColor: string; dark: { image: string; backgroundColor: string } };
  expect(splash.backgroundColor).toBe(lightColors.bg);
  expect(splash.dark.backgroundColor).toBe(darkColors.bg);
  for (const image of [splash.image, splash.dark.image]) expect(existsSync(join(import.meta.dir, "..", image))).toBe(true);
});
