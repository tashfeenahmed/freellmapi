cmake_minimum_required(VERSION 3.22.1)
project(freellmapi_native LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_C_STANDARD 11)

set(DEPS_CACHE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../../../.deps-cache")
set(NODEJS_MOBILE_DIR "${DEPS_CACHE_DIR}/nodejs-mobile")
set(SQLITE3_DIR "${DEPS_CACHE_DIR}/sqlite3")

if(NOT EXISTS "${NODEJS_MOBILE_DIR}/include/node/node.h")
    message(FATAL_ERROR "Missing nodejs-mobile headers at ${NODEJS_MOBILE_DIR}. Run 'node android/scripts/prepare-deps.mjs' first.")
endif()

if(NOT EXISTS "${SQLITE3_DIR}/sqlite3.c")
    message(FATAL_ERROR "Missing sqlite3.c at ${SQLITE3_DIR}. Run 'node android/scripts/prepare-deps.mjs' first.")
endif()

add_library(libnode SHARED IMPORTED)
set_target_properties(libnode PROPERTIES
    IMPORTED_LOCATION "${NODEJS_MOBILE_DIR}/bin/${ANDROID_ABI}/libnode.so"
)

add_library(freellm_node SHARED
    node_bridge.cpp
)
target_include_directories(freellm_node PRIVATE
    "${NODEJS_MOBILE_DIR}/include/node"
)
target_link_libraries(freellm_node
    libnode
    log
    android
)

add_library(android_sqlite SHARED
    android_sqlite_napi.cpp
    "${SQLITE3_DIR}/sqlite3.c"
)
target_include_directories(android_sqlite PRIVATE
    "${NODEJS_MOBILE_DIR}/include/node"
    "${SQLITE3_DIR}"
)
target_compile_definitions(android_sqlite PRIVATE
    NAPI_VERSION=8
    SQLITE_THREADSAFE=1
    SQLITE_ENABLE_FTS5=1
    SQLITE_ENABLE_JSON1=1
    SQLITE_DEFAULT_WAL_SYNCHRONOUS=1
    SQLITE_DQS=0
    SQLITE_DEFAULT_MEMSTATUS=0
    HAVE_USLEEP=1
)
target_compile_options(android_sqlite PRIVATE
    -O2
    -Wno-unused-parameter
)
target_link_libraries(android_sqlite
    libnode
    log
)
