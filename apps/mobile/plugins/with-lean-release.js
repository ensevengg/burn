const { withAppBuildGradle, withGradleProperties } = require("expo/config-plugins");

// Expo's template ships release builds unshrunk and with Android codecs burn
// never uses. R8 and resource shrinking only touch release builds.
const PROPERTIES = {
  "android.enableMinifyInReleaseBuilds": "true",
  "android.enableShrinkResourcesInReleaseBuilds": "true",
  "expo.gif.enabled": "false",
  "expo.webp.enabled": "false",
};

// expo-camera bundles ML Kit's own barcode engine (a 5 MB library and its
// models) for its camera view. burn only opens Play services' code scanner,
// so take the variant whose engine lives in Play services. Don't just exclude
// it, or set expo-camera's barcodeScannerEnabled to false: launchScanner looks
// for a class both variants carry and refuses to run without it. The version
// is the one barcode-scanning 17.3.0 depends on.
const MARKER = "// burn: lean release";
const GRADLE = `
${MARKER}
android.buildTypes.release.proguardFiles file("../../plugins/lean-release.pro")
configurations.configureEach {
    resolutionStrategy.dependencySubstitution {
        substitute module("com.google.mlkit:barcode-scanning") using module("com.google.android.gms:play-services-mlkit-barcode-scanning:18.3.1")
    }
}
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
