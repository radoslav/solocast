cmake_minimum_required(VERSION 3.22)
project(solocast LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

include(FetchContent)
list(INSERT CMAKE_MODULE_PATH 0 "${CMAKE_CURRENT_SOURCE_DIR}/cmake")

set(OPUS_BUILD_SHARED_LIBRARY OFF CACHE BOOL "" FORCE)
set(OPUS_BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(OPUS_BUILD_PROGRAMS OFF CACHE BOOL "" FORCE)
set(OPUS_DRED OFF CACHE BOOL "" FORCE)
set(OPUS_OSCE OFF CACHE BOOL "" FORCE)
set(OPUS_DNN OFF CACHE BOOL "" FORCE)
FetchContent_Declare(
  opus
  URL https://github.com/xiph/opus/releases/download/v1.5.2/opus-1.5.2.tar.gz
)
set(_solocast_c_flags "${CMAKE_C_FLAGS}")
set(CMAKE_C_FLAGS "${CMAKE_C_FLAGS} -O3")
if(ANDROID_ABI STREQUAL "armeabi-v7a")
  set(CMAKE_C_FLAGS "${CMAKE_C_FLAGS} -mfpu=neon")
endif()
FetchContent_MakeAvailable(opus)
set(CMAKE_C_FLAGS "${_solocast_c_flags}")

set(ENABLE_TESTING OFF CACHE BOOL "" FORCE)
set(ENABLE_PROGRAMS OFF CACHE BOOL "" FORCE)
set(GEN_FILES OFF CACHE BOOL "" FORCE)
FetchContent_Declare(
  mbedtls
  URL https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-3.6.2/mbedtls-3.6.2.tar.bz2
)
FetchContent_MakeAvailable(mbedtls)
set(SOLOCAST_MBEDTLS_INCLUDE "${mbedtls_SOURCE_DIR}/include" CACHE STRING "" FORCE)
foreach(lib mbedtls mbedx509 mbedcrypto)
  target_compile_definitions(${lib} PUBLIC MBEDTLS_USER_CONFIG_FILE="solocast_mbedtls_config.h")
  target_include_directories(${lib} PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}")
endforeach()

set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(NO_WEBSOCKET ON CACHE BOOL "" FORCE)
set(NO_EXAMPLES ON CACHE BOOL "" FORCE)
set(NO_TESTS ON CACHE BOOL "" FORCE)
set(USE_MBEDTLS ON CACHE BOOL "" FORCE)
set(PREFER_SYSTEM_LIB OFF CACHE BOOL "" FORCE)
set(ENABLE_WARNINGS_AS_ERRORS OFF CACHE BOOL "" FORCE)
set(LIBSRTP_TEST_APPS OFF CACHE BOOL "" FORCE)
set(ENABLE_MBEDTLS OFF CACHE BOOL "" FORCE)
set(ENABLE_OPENSSL OFF CACHE BOOL "" FORCE)
FetchContent_Declare(
  libdatachannel
  GIT_REPOSITORY https://github.com/paullouisageneau/libdatachannel.git
  GIT_TAG v0.23.2
  GIT_SUBMODULES "deps/libjuice;deps/libsrtp;deps/usrsctp;deps/plog"
)
FetchContent_MakeAvailable(libdatachannel)

add_library(solocast SHARED native.cpp)
target_compile_features(solocast PRIVATE cxx_std_17)
find_library(log-lib log)
target_link_libraries(solocast PRIVATE datachannel opus mbedtls mbedx509 mbedcrypto ${log-lib})
foreach(dep srtp2 usrsctp juice)
  if(TARGET ${dep})
    target_link_libraries(solocast PRIVATE ${dep})
  endif()
endforeach()
foreach(target solocast datachannel mbedtls mbedx509 mbedcrypto srtp2 juice usrsctp)
  if(TARGET ${target})
    target_compile_options(${target} PRIVATE -fno-strict-aliasing)
  endif()
endforeach()
