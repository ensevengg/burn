# R8 removes unused code but keeps names and line numbers: burn is open source
# and has no crash reporting, so a stack trace a user copies from logcat must
# read as it is, without a mapping file.
-dontobfuscate
-keepattributes SourceFile,LineNumberTable

# The QR scanner is left whole: Play services answers it through parcelables
# and registrars R8 can't follow, and it can't be exercised in CI. About 0.3 MB.
-keep class com.google.mlkit.** { *; }
-keep class com.google.android.gms.** { *; }
-keep class com.google.android.datatransport.** { *; }
-keep class com.google.firebase.** { *; }
-keep class expo.modules.camera.** { *; }
