#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <unistd.h>

#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "node.h"

namespace {

constexpr const char* kLogTag = "FreeLLMNode";
std::atomic<bool> g_node_started{false};

struct PipeReaderArgs {
    int fd;
    int priority;
};

void* log_pipe_thread(void* arg) {
    auto* info = static_cast<PipeReaderArgs*>(arg);
    const int fd = info->fd;
    const int priority = info->priority;
    delete info;

    char buf[4096];
    std::string pending;
    while (true) {
        const ssize_t n = read(fd, buf, sizeof(buf));
        if (n <= 0) {
            break;
        }
        pending.append(buf, static_cast<size_t>(n));
        size_t pos = 0;
        while (true) {
            const size_t nl = pending.find('\n', pos);
            if (nl == std::string::npos) {
                break;
            }
            const std::string line = pending.substr(pos, nl - pos);
            if (!line.empty()) {
                __android_log_write(priority, kLogTag, line.c_str());
            }
            pos = nl + 1;
        }
        if (pos > 0) {
            pending.erase(0, pos);
        }
        if (pending.size() > 16384) {
            __android_log_write(priority, kLogTag, pending.c_str());
            pending.clear();
        }
    }
    if (!pending.empty()) {
        __android_log_write(priority, kLogTag, pending.c_str());
    }
    close(fd);
    return nullptr;
}

void redirect_stdio_to_logcat() {
    setvbuf(stdout, nullptr, _IOLBF, 0);
    setvbuf(stderr, nullptr, _IOLBF, 0);

    int out_pipe[2] = {-1, -1};
    if (pipe(out_pipe) == 0) {
        dup2(out_pipe[1], STDOUT_FILENO);
        close(out_pipe[1]);
        pthread_t tid;
        auto* args = new PipeReaderArgs{out_pipe[0], ANDROID_LOG_INFO};
        if (pthread_create(&tid, nullptr, log_pipe_thread, args) == 0) {
            pthread_detach(tid);
        } else {
            delete args;
            close(out_pipe[0]);
        }
    }

    int err_pipe[2] = {-1, -1};
    if (pipe(err_pipe) == 0) {
        dup2(err_pipe[1], STDERR_FILENO);
        close(err_pipe[1]);
        pthread_t tid;
        auto* args = new PipeReaderArgs{err_pipe[0], ANDROID_LOG_ERROR};
        if (pthread_create(&tid, nullptr, log_pipe_thread, args) == 0) {
            pthread_detach(tid);
        } else {
            delete args;
            close(err_pipe[0]);
        }
    }
}

std::string jstring_to_std(JNIEnv* env, jstring value) {
    if (!value) return {};
    const char* utf = env->GetStringUTFChars(value, nullptr);
    if (!utf) return {};
    std::string out(utf);
    env->ReleaseStringUTFChars(value, utf);
    return out;
}

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_com_freellmapi_app_NodeServerBridge_nativeStartNode(
    JNIEnv* env,
    jclass /* clazz */,
    jobjectArray jArgs,
    jobjectArray jEnvKeys,
    jobjectArray jEnvValues) {
    bool expected = false;
    if (!g_node_started.compare_exchange_strong(expected, true)) {
        __android_log_write(ANDROID_LOG_WARN, kLogTag, "Node runtime already started in this process");
        return -1;
    }

    redirect_stdio_to_logcat();

    if (jEnvKeys && jEnvValues) {
        const jsize env_count = env->GetArrayLength(jEnvKeys);
        const jsize val_count = env->GetArrayLength(jEnvValues);
        const jsize n = env_count < val_count ? env_count : val_count;
        for (jsize i = 0; i < n; ++i) {
            auto* j_key = static_cast<jstring>(env->GetObjectArrayElement(jEnvKeys, i));
            auto* j_val = static_cast<jstring>(env->GetObjectArrayElement(jEnvValues, i));
            const std::string key = jstring_to_std(env, j_key);
            const std::string val = jstring_to_std(env, j_val);
            if (!key.empty()) {
                setenv(key.c_str(), val.c_str(), 1);
            }
            if (j_key) env->DeleteLocalRef(j_key);
            if (j_val) env->DeleteLocalRef(j_val);
        }
    }

    const jsize argc = jArgs ? env->GetArrayLength(jArgs) : 0;
    if (argc <= 0) {
        __android_log_write(ANDROID_LOG_ERROR, kLogTag, "nativeStartNode called with empty args");
        return -2;
    }

    std::vector<std::string> arg_strings;
    arg_strings.reserve(static_cast<size_t>(argc));
    size_t total_bytes = 0;
    for (jsize i = 0; i < argc; ++i) {
        auto* j_arg = static_cast<jstring>(env->GetObjectArrayElement(jArgs, i));
        arg_strings.push_back(jstring_to_std(env, j_arg));
        if (j_arg) env->DeleteLocalRef(j_arg);
        total_bytes += arg_strings.back().size() + 1;
    }

    // libuv's uv_setup_args expects argv strings packed contiguously in memory.
    std::vector<char> contiguous_buf(total_bytes, '\0');
    std::vector<char*> argv(static_cast<size_t>(argc), nullptr);
    char* cursor = contiguous_buf.data();
    for (jsize i = 0; i < argc; ++i) {
        const std::string& s = arg_strings[static_cast<size_t>(i)];
        std::memcpy(cursor, s.data(), s.size());
        cursor[s.size()] = '\0';
        argv[static_cast<size_t>(i)] = cursor;
        cursor += s.size() + 1;
    }

    __android_log_print(ANDROID_LOG_INFO, kLogTag, "Starting embedded Node.js runtime (%d args)", argc);
    const int exit_code = node::Start(static_cast<int>(argc), argv.data());
    __android_log_print(ANDROID_LOG_INFO, kLogTag, "Embedded Node.js exited with code %d", exit_code);
    return exit_code;
}
