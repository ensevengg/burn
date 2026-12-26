import * as SplashScreen from "expo-splash-screen";

const FADE_MS = 250;

/** Call before the first render, or the launch screen leaves on its own. */
export function holdLaunchScreen(): void {
  void SplashScreen.preventAutoHideAsync().catch(() => {});
  SplashScreen.setOptions({ fade: true, duration: FADE_MS });
}

export function fadeLaunchScreen(): void {
  SplashScreen.hide();
}
