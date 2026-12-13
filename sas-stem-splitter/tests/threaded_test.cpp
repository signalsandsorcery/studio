// The threaded driver without model weights: an identity "separation" (every
// source is the input) must come back as the input after segmentation and
// recombination, for any thread count; progress is monotonic and ends at 1;
// the thread count respects the input length; a failing segment's error
// reaches the caller.
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <stdexcept>
#include <string>
#include <vector>

#include "threaded.h"

using namespace sas_stem_splitter;

namespace {

int failures = 0;

void check(bool ok, const std::string& what) {
    if (!ok) {
        std::fprintf(stderr, "FAIL: %s\n", what.c_str());
        ++failures;
    }
}

Eigen::MatrixXf signal(Eigen::Index frames) {
    Eigen::MatrixXf a(2, frames);
    for (Eigen::Index i = 0; i < frames; ++i) {
        a(0, i) = std::sin(0.01f * static_cast<float>(i)) + 0.25f * std::sin(0.37f * static_cast<float>(i));
        a(1, i) = std::cos(0.013f * static_cast<float>(i));
    }
    return a;
}

// Identity: each of `sources` targets is the segment, scaled by (target + 1),
// with progress reported in steps.
SegmentInference identity(int sources) {
    return [sources](const Eigen::MatrixXf& s, const std::function<void(float, const std::string&)>& cb) {
        Eigen::Tensor3dXf out(sources, 2, s.cols());
        for (int t = 0; t < sources; ++t)
            for (int ch = 0; ch < 2; ++ch)
                for (Eigen::Index i = 0; i < s.cols(); ++i) out(t, ch, i) = s(ch, i) * static_cast<float>(t + 1);
        for (int step = 1; step <= 10; ++step) cb(static_cast<float>(step) / 10.0f, "");
        return out;
    };
}

void reconstructs(int threads, Eigen::Index frames) {
    const Eigen::MatrixXf a = signal(frames);
    std::vector<float> seen;
    const Eigen::Tensor3dXf out =
        threaded_inference(identity(4), a, threads, 4, [&seen](float p) { seen.push_back(p); });
    const std::string tag = std::to_string(threads) + " threads, " + std::to_string(frames) + " frames";
    check(out.dimension(0) == 4 && out.dimension(1) == 2 && out.dimension(2) == frames, "shape, " + tag);
    float worst = 0.0f;
    for (int t = 0; t < 4; ++t)
        for (int ch = 0; ch < 2; ++ch)
            for (Eigen::Index i = 0; i < frames; ++i)
                worst = std::max(worst, std::fabs(out(t, ch, i) - a(ch, i) * static_cast<float>(t + 1)));
    check(worst < 1e-5f, "identity reconstructs the input (max error " + std::to_string(worst) + "), " + tag);
    bool monotonic = !seen.empty();
    for (std::size_t i = 1; i < seen.size(); ++i) monotonic = monotonic && seen[i] >= seen[i - 1];
    check(monotonic, "progress never decreases, " + tag);
    check(!seen.empty() && std::fabs(seen.back() - 1.0f) < 1e-6f, "progress ends at 1, " + tag);
}

}  // namespace

int main() {
    // The length bound.
    check(threads_for_length(4, 0) == 1, "empty input: one thread");
    check(threads_for_length(4, kMinThreadFrames - 1) == 1, "under one minimum segment: one thread");
    check(threads_for_length(4, 3 * kMinThreadFrames) == 3, "three minimum segments: three threads");
    check(threads_for_length(4, 100 * kMinThreadFrames) == 4, "long input: the requested threads");
    check(threads_for_length(1, 100 * kMinThreadFrames) == 1, "one requested: one");

    // Reconstruction: uneven lengths, a song, a clip shorter than the threads
    // need, and a length a thread count does not divide.
    reconstructs(1, 44100 * 20);
    reconstructs(2, 44100 * 20 + 7);
    reconstructs(4, 44100 * 180);
    reconstructs(4, 44100 * 5);
    reconstructs(3, 3 * kMinThreadFrames + 1);
    reconstructs(8, 44100 * 61 + 13);

    // One thread is the plain call: the whole input in one piece.
    {
        Eigen::Index got = -1;
        const SegmentInference probe = [&got](const Eigen::MatrixXf& s,
                                              const std::function<void(float, const std::string&)>& cb) {
            got = s.cols();
            cb(1.0f, "");
            return Eigen::Tensor3dXf(4, 2, s.cols());
        };
        threaded_inference(probe, signal(44100 * 30), 1, 4, [](float) {});
        check(got == 44100 * 30, "one thread passes the whole input unpadded");
    }

    // A segment whose progress goes backwards: what the caller sees never does.
    {
        const SegmentInference wobbly = [](const Eigen::MatrixXf& s,
                                           const std::function<void(float, const std::string&)>& cb) {
            cb(0.6f, "");
            cb(0.2f, "");
            cb(1.0f, "");
            return Eigen::Tensor3dXf(4, 2, s.cols());
        };
        std::vector<float> seen;
        threaded_inference(wobbly, signal(44100 * 40), 4, 4, [&seen](float p) { seen.push_back(p); });
        bool monotonic = !seen.empty();
        for (std::size_t i = 1; i < seen.size(); ++i) monotonic = monotonic && seen[i] >= seen[i - 1];
        check(monotonic, "a segment's backward progress never reaches the caller");
    }

    // A segment that throws: the error reaches the caller after every thread joins.
    {
        bool threw = false;
        const SegmentInference bad = [](const Eigen::MatrixXf& s,
                                        const std::function<void(float, const std::string&)>&) -> Eigen::Tensor3dXf {
            if (s(0, 0) > -100.0f) throw std::runtime_error("segment failed");
            return Eigen::Tensor3dXf(4, 2, s.cols());
        };
        try {
            threaded_inference(bad, signal(44100 * 40), 4, 4, [](float) {});
        } catch (const std::runtime_error&) {
            threw = true;
        }
        check(threw, "a failing segment's error is rethrown");
    }

    if (failures == 0) std::printf("splitter_threaded_test: all checks passed\n");
    return failures == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
