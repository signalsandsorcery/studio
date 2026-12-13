#pragma once

// Multi-core separation: the input is cut into one overlapping segment per
// thread, each separated independently, and the results cross-faded back
// together. Adapted from demucs.cpp's cli-apps/threaded_inference.hpp (MIT,
// Copyright (c) Sevag Hanssian), which follows free-music-demixer. Changes from
// upstream:
//   - per-thread progress is combined into one monotonic callback (upstream
//     prints text per thread to stdout, which would break the JSON protocol);
//   - the thread count is bounded by the input length (upstream's segment
//     arithmetic goes negative when the input is shorter than the threads);
//   - the per-segment inference is a parameter, so the segmentation and
//     recombination can be tested without model weights.

#include <Eigen/Dense>
#include <functional>
#include <string>
#include "tensor.hpp"  // demucs.cpp: Eigen::Tensor3dXf

namespace sas_stem_splitter {

// One segment's separation: (2, n) stereo in, (sources, 2, n) out. The callback
// takes that segment's progress in [0, 1].
using SegmentInference = std::function<Eigen::Tensor3dXf(
    const Eigen::MatrixXf& segment,
    const std::function<void(float, const std::string&)>& progress)>;

// The shortest per-thread segment worth separating on its own (about one
// demucs segment, 8 s at 44.1 kHz); shorter inputs use fewer threads.
constexpr Eigen::Index kMinThreadFrames = 8 * 44100;

// Upstream's overlap: 0.75 s at 44.1 kHz on each side of every segment.
constexpr int kThreadOverlapFrames = 33075;

// The thread count actually used for an input of `frames` frames: at least 1,
// at most `requested`, and no more than one per kMinThreadFrames.
int threads_for_length(int requested, Eigen::Index frames);

// Separates `audio` with `threads` threads (bounded by threads_for_length).
// With one thread `infer` runs once on the whole input, unchanged. `progress`
// receives the mean of the threads' progress, never decreasing, from one
// thread at a time.
Eigen::Tensor3dXf threaded_inference(const SegmentInference& infer,
                                     const Eigen::MatrixXf& audio, int threads,
                                     int sources,
                                     const std::function<void(float)>& progress);

}  // namespace sas_stem_splitter
