import { requireOptionalNativeModule } from "expo";
import * as SplashScreen from "expo-splash-screen";
import type { ThemeMode } from "./theme-context";

const FADE_MS = 250;

const launchTheme = requireOptionalNativeModule<{
  setMode: (mode: ThemeMode) => void;
  setLightNavigationBar: (light: boolean) => Promise<void>;
}>("BurnLaunchTheme");

/** Call before the first render, or the launch screen leaves on its own. */
export function holdLaunchScreen(): void {
  void SplashScreen.preventAutoHideAsync().catch(() => {});
  SplashScreen.setOptions({ fade: true, duration: FADE_MS });
}

export function fadeLaunchScreen(): void {
  SplashScreen.hide();
}

/**
 * Android draws the launch screen before any of burn's code runs, in the
 * phone's theme. This has it use burn's own setting from the next launch on.
 */
export function setLaunchTheme(mode: ThemeMode): void {
  launchTheme?.setMode(mode);
}

/** Match the strip behind the phone's navigation buttons to the palette in use. */
export function setNavigationBar(resolved: "light" | "dark"): void {
  void launchTheme?.setLightNavigationBar(resolved === "light").catch(() => {});
}
