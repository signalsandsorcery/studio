#include "threaded.h"

#include <algorithm>
#include <cmath>
#include <mutex>
#include <thread>
#include <vector>

namespace sas_stem_splitter {

int threads_for_length(int requested, Eigen::Index frames) {
    const Eigen::Index by_length = frames / kMinThreadFrames;
    const Eigen::Index n = std::min<Eigen::Index>(requested, by_length);
    return static_cast<int>(std::max<Eigen::Index>(1, n));
}

Eigen::Tensor3dXf threaded_inference(const SegmentInference& infer,
                                     const Eigen::MatrixXf& audio, int threads,
                                     int sources,
                                     const std::function<void(float)>& progress) {
    const int n = threads_for_length(threads, audio.cols());
    if (n == 1) {
        return infer(audio, [&progress](float p, const std::string&) { progress(p); });
    }

    const int O = kThreadOverlapFrames;
    const int total = static_cast<int>(audio.cols());
    const int seg = static_cast<int>(std::ceil(static_cast<float>(total) / n));

    // Each segment: its own frames with O frames of context on each side. The
    // first segment's left context repeats the first frame; the last segment's
    // right context is the remaining input (zero-padded).
    std::vector<Eigen::MatrixXf> segments;
    segments.reserve(n);
    for (int i = 0; i < n; ++i) {
        const int start = i * seg;
        const int end = std::min(total, start + seg);
        Eigen::MatrixXf s = Eigen::MatrixXf::Zero(2, end - start + 2 * O);
        if (i == 0) {
            s.block(0, 0, 2, O).colwise() = audio.col(0);
        } else {
            s.block(0, 0, 2, O) = audio.block(0, start - O, 2, O);
        }
        if (i == n - 1) {
            const int remaining = total - end;
            s.block(0, end - start + O, 2, remaining) = audio.block(0, end, 2, remaining);
        } else {
            s.block(0, end - start + O, 2, O) = audio.block(0, end, 2, O);
        }
        s.block(0, O, 2, end - start) = audio.block(0, start, 2, end - start);
        segments.push_back(std::move(s));
    }

    // Progress: each thread's latest fraction; the mean goes out under one lock
    // and never decreases.
    std::mutex progress_mutex;
    std::vector<float> fractions(n, 0.0f);
    float reported = 0.0f;
    auto report = [&](int i, float p) {
        std::lock_guard<std::mutex> lock(progress_mutex);
        fractions[i] = std::clamp(p, 0.0f, 1.0f);
        float sum = 0.0f;
        for (float f : fractions) sum += f;
        const float mean = sum / static_cast<float>(n);
        if (mean > reported) {
            reported = mean;
            progress(mean);
        }
    };

    std::vector<Eigen::Tensor3dXf> outs(n);
    std::vector<std::exception_ptr> errors(n);
    std::vector<std::thread> pool;
    pool.reserve(n);
    for (int i = 0; i < n; ++i) {
        pool.emplace_back([&, i]() {
            try {
                outs[i] = infer(segments[i],
                                [&report, i](float p, const std::string&) { report(i, p); });
            } catch (...) {
                errors[i] = std::current_exception();
            }
        });
    }
    for (auto& t : pool) t.join();
    for (auto& e : errors) {
        if (e) std::rethrow_exception(e);
    }

    // Recombination, as upstream: inside its own frames a segment has weight 1;
    // across the overlaps both neighbours are weighted by a triangular ramp, and
    // every frame is divided by its total weight.
    Eigen::VectorXf ramp(seg);
    for (int i = 0; i < seg; ++i) ramp(i) = static_cast<float>(std::min(i + 1, seg - i));
    ramp /= ramp.maxCoeff();

    Eigen::Tensor3dXf out(sources, 2, total);
    out.setZero();
    Eigen::VectorXf weight_sum = Eigen::VectorXf::Zero(total);
    for (int i = 0; i < n; ++i) {
        const int start = i * seg;
        const int len = static_cast<int>(outs[i].dimension(2));
        for (int j = 0; j < seg + 2 * O && j < len; ++j) {
            const int g = start + j - O;
            if (g < 0 || g >= total) continue;
            float w = 1.0f;
            if (j < O) {
                w = ramp(j);
            } else if (j >= seg) {
                w = ramp(seg + 2 * O - j - 1);
            }
            for (int t = 0; t < sources; ++t) {
                for (int ch = 0; ch < 2; ++ch) out(t, ch, g) += outs[i](t, ch, j) * w;
            }
            weight_sum(g) += w;
        }
    }
    for (int g = 0; g < total; ++g) {
        if (weight_sum(g) <= 0.0f) continue;
        for (int t = 0; t < sources; ++t) {
            for (int ch = 0; ch < 2; ++ch) out(t, ch, g) /= weight_sum(g);
        }
    }
    return out;
}

}  // namespace sas_stem_splitter
