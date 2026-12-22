# Keep native JNI methods in NodeServerBridge and WebView JS bridge methods.
-keepclasseswithmembers class com.freellmapi.app.NodeServerBridge {
    native <methods>;
}
-keepclassmembers class com.freellmapi.app.MainActivity$AndroidExportBridge {
    public *;
}
