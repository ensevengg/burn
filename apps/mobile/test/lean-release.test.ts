import { expect, test } from "bun:test";
import withLeanRelease from "../plugins/with-lean-release";

type Item = { type: string; key?: string; value?: string };
type Mod<T> = (config: { modResults: T; modRequest: object }) => Promise<{ modResults: T }>;
type Mods = { gradleProperties: Mod<Item[]>; appBuildGradle: Mod<{ language: string; contents: string }> };

const mods = (): Mods => {
  const config = withLeanRelease({ name: "burn", slug: "burn" }) as unknown as { mods: { android: Mods } };
  return config.mods.android;
};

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
