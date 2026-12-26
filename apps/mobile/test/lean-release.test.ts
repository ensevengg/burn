import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import withLeanRelease from "../plugins/with-lean-release";

type Item = { type: string; key?: string; value?: string };
type Mod<T> = (config: { modResults: T; modRequest: object }) => Promise<{ modResults: T }>;
type Mods = { gradleProperties: Mod<Item[]>; appBuildGradle: Mod<{ language: string; contents: string }> };

const mods = (): Mods => {
  const config = withLeanRelease({ name: "burn", slug: "burn" }) as unknown as { mods: { android: Mods } };
  return config.mods.android;
};
const camera = dirname(require.resolve("expo-camera/package.json"));

test("release builds shrink, whatever the template sets", async () => {
  const { modResults } = await mods().gradleProperties({
    modRequest: {},
    modResults: [
      { type: "property", key: "hermesEnabled", value: "true" },
      { type: "property", key: "expo.gif.enabled", value: "true" },
    ],
  });
  expect(modResults.map((item) => `${item.key}=${item.value}`)).toEqual([
    "hermesEnabled=true",
    "android.enableMinifyInReleaseBuilds=true",
    "android.enableShrinkResourcesInReleaseBuilds=true",
    "expo.gif.enabled=false",
    "expo.webp.enabled=false",
  ]);
});

test("the Gradle block is added once", async () => {
  const once = await mods().appBuildGradle({ modRequest: {}, modResults: { language: "groovy", contents: "android {}\n" } });
  const contents = once.modResults.contents;
  expect(contents).toContain("lean-release.pro");
  const twice = await mods().appBuildGradle({ modRequest: {}, modResults: { language: "groovy", contents } });
  expect(twice.modResults.contents).toBe(contents);
});

// A failure here means expo-camera changed what the substitution relies on:
// recheck its version and that Machines → + → Scan QR code still opens.
test("expo-camera still pulls in the barcode engine we substitute", () => {
  const gradle = readFileSync(join(camera, "android/build.gradle"), "utf8");
  expect(gradle).toContain('"com.google.mlkit:barcode-scanning:17.3.0"');
  const utils = readFileSync(join(camera, "android/src/main/java/expo/modules/camera/utils/CameraUtils.kt"), "utf8");
  expect(utils).toContain('Class.forName("com.google.mlkit.vision.barcode.BarcodeScanning")');
});
