package dev.burn.launchtheme

import android.app.UiModeManager
import android.os.Build
import androidx.core.view.WindowCompat
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Tells Android which theme the person picked inside burn. Android remembers
 * it, and paints the next launch screen with it before the app is running.
 * No library exposes this call. Before Android 12 it doesn't exist, and the
 * launch screen follows the phone.
 */
class LaunchThemeModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BurnLaunchTheme")

    Function("setMode") { mode: String ->
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        appContext.reactContext?.getSystemService(UiModeManager::class.java)?.setApplicationNightMode(
          when (mode) {
            "dark" -> UiModeManager.MODE_NIGHT_YES
            "light" -> UiModeManager.MODE_NIGHT_NO
            // Clears the override: the app follows the phone again.
            else -> UiModeManager.MODE_NIGHT_AUTO
          }
        )
      }
    }

    // Android colours the strip behind the navigation buttons once, when the
    // app starts, and React Native only restyles the status bar.
    AsyncFunction("setLightNavigationBar") { light: Boolean ->
      appContext.currentActivity?.window?.let {
        WindowCompat.getInsetsController(it, it.decorView).isAppearanceLightNavigationBars = light
      }
    }.runOnQueue(Queues.MAIN)
  }
}
