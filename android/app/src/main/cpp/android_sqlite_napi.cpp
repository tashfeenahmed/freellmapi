#include <jni.h>
#include <android/log.h>

#define LOG_TAG "FreeLLMAPI_Native"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)

extern "C" JNIEXPORT jstring JNICALL
Java_com_freellmapi_app_MainActivity_getNativeVersion(JNIEnv* env, jobject /* this */) {
    return env->NewStringUTF("1.0.0-universal");
}
