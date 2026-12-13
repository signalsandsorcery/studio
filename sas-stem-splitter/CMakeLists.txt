cmake_minimum_required(VERSION 3.22)

if(APPLE)
    set(CMAKE_OSX_DEPLOYMENT_TARGET "10.15" CACHE STRING "" FORCE)
endif()

project(SASStemSplitter VERSION 0.2.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release)
endif()

# Match demucs.cpp's release flags except drop -march=native (breaks cross-arch
# builds) and don't pass -Ofast (we keep math semantics predictable for parity
# vs PyTorch). -O3 + the non-unsafe variants give us "quality over speed".
# MSVC keeps its default /O2 /Ob2 /DNDEBUG with /fp:precise — the same
# "no unsafe float reassociation" intent.
if(NOT MSVC)
    set(CMAKE_CXX_FLAGS_RELEASE "-O3 -DNDEBUG -fno-unsafe-math-optimizations -freciprocal-math -fno-signed-zeros")
endif()

# Compiler-portable warning flags (GCC/Clang keep the original set; the macOS
# build is unchanged).
if(MSVC)
    set(SAS_SUPPRESS_WARNINGS_FLAG /w)
    set(SAS_STRICT_WARNINGS /W4)
else()
    set(SAS_SUPPRESS_WARNINGS_FLAG -w)
    set(SAS_STRICT_WARNINGS -Wall -Wextra -Wpedantic)
endif()

# nlohmann/json for JSON emission on the CLI wire.
include(FetchContent)
FetchContent_Declare(
    nlohmann_json
    GIT_REPOSITORY https://github.com/nlohmann/json.git
    GIT_TAG v3.11.3
)
FetchContent_MakeAvailable(nlohmann_json)

# ---- demucs.cpp static library ----------------------------------------------
# We don't use add_subdirectory(third_party/demucs.cpp) because their
# CMakeLists also builds 6 CLIs that need libnyquist + googletest. Instead we
# compile their src/*.cpp directly, which is exactly what their CMakeLists
# does to produce demucs.cpp.lib.
file(GLOB DEMUCS_CPP_SOURCES "third_party/demucs.cpp/src/*.cpp")

add_library(demucs_cpp_lib STATIC ${DEMUCS_CPP_SOURCES})
# Mark demucs.cpp + Eigen as SYSTEM so their warnings don't leak into our
# -Wall -Wextra -Wpedantic build. (Eigen emits hundreds of "unused parameter"
# notices that aren't actionable for us.)
target_include_directories(demucs_cpp_lib SYSTEM PUBLIC
    ${CMAKE_CURRENT_SOURCE_DIR}/third_party/demucs.cpp/src
    ${CMAKE_CURRENT_SOURCE_DIR}/third_party/demucs.cpp/vendor/eigen
)
# demucs.cpp's source uses some implicit conversions and unused-parameter
# warnings under our flags. Suppress so our wrapper still compiles -Wall clean.
target_compile_options(demucs_cpp_lib PRIVATE ${SAS_SUPPRESS_WARNINGS_FLAG})

if(APPLE)
    # Apple Accelerate provides BLAS for both arm64 and x86_64 natively — no
    # homebrew toolchain required for cross-arch builds. Eigen dispatches to
    # BLAS when EIGEN_USE_BLAS is defined.
    target_compile_definitions(demucs_cpp_lib PUBLIC EIGEN_USE_BLAS)
    target_link_libraries(demucs_cpp_lib PUBLIC "-framework Accelerate")
elseif(WIN32)
    # No system BLAS on Windows; use Eigen's built-in kernels (slower inference,
    # identical output). Swap in OpenBLAS later if splitter throughput matters.
    # Eigen's heavy templates (crosstransformer) overflow the default COFF
    # section limit — /bigobj is required.
    if(MSVC)
        target_compile_options(demucs_cpp_lib PUBLIC /bigobj)
        # Windows x64 (#267): Eigen's kernels for AVX2 + FMA (Eigen enables FMA under MSVC with __AVX2__), the
        # Windows counterpart of Linux's x86-64-v3. A CPU without AVX2 cannot run this binary: the app checks first
        # (sas-audio-tool's `cpu` command) and refuses the split with a clear message.
        target_compile_options(demucs_cpp_lib PUBLIC /arch:AVX2)
    endif()
elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "x86_64|AMD64")
    # Linux x86-64 (#267): Eigen's own kernels for x86-64-v3 (AVX2 + FMA), no system BLAS. Ubuntu's default
    # libblas.so.3 is the generic reference BLAS, about 4.4x slower than Eigen here (measured on #267); Eigen alone
    # is within ~9% of OpenBLAS and adds no package dependency. A CPU without AVX2/FMA cannot run this binary: the
    # app checks first and refuses the split with a clear message (stem-splitter-cpu.ts).
    target_compile_options(demucs_cpp_lib PUBLIC -march=x86-64-v3)
else()
    target_compile_definitions(demucs_cpp_lib PUBLIC EIGEN_USE_BLAS)
    find_package(BLAS REQUIRED)
    target_link_libraries(demucs_cpp_lib PUBLIC ${BLAS_LIBRARIES})
endif()

# ---- our CLI executable -----------------------------------------------------
add_executable(sas-stem-splitter
    src/main.cpp
    src/cli.cpp
    src/audio_io.cpp
    src/progress.cpp
    src/inference.cpp
    src/threaded.cpp
    third_party/libsamplerate/samplerate.c
    third_party/libsamplerate/src_linear.c
    third_party/libsamplerate/src_zoh.c
    third_party/libsamplerate/src_sinc.c
)

# libsamplerate options (mirror sas-audio-tool): keep medium-quality sinc, skip
# the 8.8 MB best-quality coefficient table.
set_source_files_properties(
    third_party/libsamplerate/samplerate.c
    third_party/libsamplerate/src_sinc.c
    third_party/libsamplerate/src_linear.c
    third_party/libsamplerate/src_zoh.c
    PROPERTIES
        COMPILE_FLAGS "${SAS_SUPPRESS_WARNINGS_FLAG}"
        COMPILE_DEFINITIONS "ENABLE_SINC_FAST_CONVERTER;ENABLE_SINC_MEDIUM_CONVERTER;HAVE_STDBOOL_H;PACKAGE=\"libsamplerate\";VERSION=\"0.2.2\""
)

target_include_directories(sas-stem-splitter PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/src
    ${CMAKE_CURRENT_SOURCE_DIR}/third_party
    ${CMAKE_CURRENT_SOURCE_DIR}/third_party/dr_libs
    ${CMAKE_CURRENT_SOURCE_DIR}/third_party/minimp3
    ${CMAKE_CURRENT_SOURCE_DIR}/third_party/stb
    ${CMAKE_CURRENT_SOURCE_DIR}/third_party/libsamplerate
)

target_link_libraries(sas-stem-splitter PRIVATE
    demucs_cpp_lib
    nlohmann_json::nlohmann_json
)

target_compile_options(sas-stem-splitter PRIVATE
    ${SAS_STRICT_WARNINGS}
)

if(MSVC)
    target_compile_definitions(sas-stem-splitter PRIVATE
        _USE_MATH_DEFINES
        _CRT_SECURE_NO_WARNINGS
    )
    target_compile_options(sas-stem-splitter PRIVATE /bigobj)
endif()

# The threaded driver's own test (no model weights): `cmake -DSAS_STEM_SPLITTER_TESTS=ON`,
# then `ctest`. Off by default so the shipped build is unchanged.
option(SAS_STEM_SPLITTER_TESTS "Build the stem splitter's tests" OFF)
if(SAS_STEM_SPLITTER_TESTS)
    enable_testing()
    add_executable(splitter_threaded_test tests/threaded_test.cpp src/threaded.cpp)
    target_include_directories(splitter_threaded_test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
    target_link_libraries(splitter_threaded_test PRIVATE demucs_cpp_lib)
    target_compile_options(splitter_threaded_test PRIVATE ${SAS_STRICT_WARNINGS})
    add_test(NAME splitter_threaded_test COMMAND splitter_threaded_test)
endif()

# Stage to sas-app resources for packaging (mirrors sas-audio-tool).
set(SAS_APP_RESOURCES "${CMAKE_CURRENT_SOURCE_DIR}/../sas-app/resources/stem-splitter")
if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/../sas-app")
    if(WIN32)
        set(ARCH_SUBDIR "win32-x64")
    elseif(CMAKE_OSX_ARCHITECTURES)
        set(ARCH_SUBDIR "${CMAKE_OSX_ARCHITECTURES}")
    elseif(CMAKE_SYSTEM_PROCESSOR STREQUAL "arm64" OR CMAKE_SYSTEM_PROCESSOR STREQUAL "aarch64")
        set(ARCH_SUBDIR "arm64")
    else()
        set(ARCH_SUBDIR "x86_64")
    endif()

    add_custom_command(TARGET sas-stem-splitter POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E make_directory "${SAS_APP_RESOURCES}/${ARCH_SUBDIR}"
        COMMAND ${CMAKE_COMMAND} -E copy "$<TARGET_FILE:sas-stem-splitter>" "${SAS_APP_RESOURCES}/${ARCH_SUBDIR}/"
        COMMENT "Staging sas-stem-splitter to sas-app/resources/stem-splitter/${ARCH_SUBDIR}"
    )
endif()

message(STATUS "")
message(STATUS "SAS Stem Splitter Configuration:")
message(STATUS "  C++ Standard: ${CMAKE_CXX_STANDARD}")
message(STATUS "  Build Type:   ${CMAKE_BUILD_TYPE}")
message(STATUS "  Arch:         ${CMAKE_OSX_ARCHITECTURES}${CMAKE_SYSTEM_PROCESSOR}")
message(STATUS "")
