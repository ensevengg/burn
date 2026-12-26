const { withAppBuildGradle, withGradleProperties } = require("expo/config-plugins");

// Expo's template ships release builds unshrunk and with Android codecs burn
// never uses. R8 and resource shrinking only touch release builds.
const PROPERTIES = {
  "android.enableMinifyInReleaseBuilds": "true",
  "android.enableShrinkResourcesInReleaseBuilds": "true",
  "expo.gif.enabled": "false",
  "expo.webp.enabled": "false",
};

const MARKER = "// burn: lean release";
const GRADLE = `
${MARKER}
android.buildTypes.release.proguardFiles file("../../plugins/lean-release.pro")
`;

module.exports = (config) => {
  config = withGradleProperties(config, (config) => {
    config.modResults = config.modResults.filter((item) => !(item.type === "property" && item.key in PROPERTIES));
    for (const [key, value] of Object.entries(PROPERTIES)) config.modResults.push({ type: "property", key, value });
    return config;
  });
  return withAppBuildGradle(config, (config) => {
    if (!config.modResults.contents.includes(MARKER)) config.modResults.contents += GRADLE;
    return config;
  });
};
