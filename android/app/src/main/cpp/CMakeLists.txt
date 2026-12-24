cmake_minimum_required(VERSION 3.22.1)

project("freellm_android")

add_library(
    android_sqlite
    SHARED
    android_sqlite_napi.cpp
)

find_library(
    log-lib
    log
)

target_link_libraries(
    android_sqlite
    ${log-lib}
)
