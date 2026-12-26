# R8 removes unused code but keeps names and line numbers: burn is open source
# and has no crash reporting, so a stack trace a user copies from logcat must
# read as it is, without a mapping file.
-dontobfuscate
-keepattributes SourceFile,LineNumberTable
