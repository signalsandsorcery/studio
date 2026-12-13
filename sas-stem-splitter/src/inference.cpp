#include "inference.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <filesystem>
#include <stdexcept>
#include <string>

#include "audio_io.h"
#include "cli.h"
#include "progress.h"
#include "threaded.h"

// demucs.cpp public headers
#include "dsp.hpp"
#include "model.hpp"
#include "tensor.hpp"

namespace sas_stem_splitter {

namespace {

// Stem ordering used by demucs htdemucs and htdemucs_ft.
const std::array<const char*, 4> kStemNames = {"drums", "bass", "other", "vocals"};

// Locate the ggml weights file for a given fine-tuned stem inside model_dir.
// Looks for any file whose name contains the stem token, matching how
// demucs.cpp's reference cli-apps/demucs_ft.cpp scans the directory.
std::string find_ft_weights(const std::string& model_dir, const std::string& stem) {
    if (!std::filesystem::is_directory(model_dir)) {
        throw std::runtime_error(
            "model directory does not exist: " + model_dir +
            " — pass --model-path or set SAS_STEM_SPLITTER_MODEL_PATH to a "
            "directory containing the ggml weights "
            "(htdemucs_ft_{drums,bass,other,vocals} or htdemucs). "
            "See sas-stem-splitter/README.md for where to download them.");
    }
    const std::string token = "htdemucs_ft_" + stem;
    for (const auto& entry : std::filesystem::directory_iterator(model_dir)) {
        const std::string p = entry.path().string();
        if (p.find(token) != std::string::npos) return p;
    }
    throw std::runtime_error("no fine-tuned weights for '" + stem +
                             "' found in " + model_dir + " (looked for *" +
                             token + "*)");
}

std::string find_single_weights(const std::string& model_dir, const std::string& stem_token) {
    if (!std::filesystem::is_directory(model_dir)) {
        throw std::runtime_error(
            "model directory does not exist: " + model_dir +
            " — pass --model-path or set SAS_STEM_SPLITTER_MODEL_PATH to a "
            "directory containing the ggml weights "
            "(htdemucs_ft_{drums,bass,other,vocals} or htdemucs). "
            "See sas-stem-splitter/README.md for where to download them.");
    }
    for (const auto& entry : std::filesystem::directory_iterator(model_dir)) {
        const std::string p = entry.path().string();
        if (p.find(stem_token) != std::string::npos) return p;
    }
    throw std::runtime_error("no '" + stem_token + "' weights found in " +
                             model_dir);
}

// Map a single-model demucs.cpp progress (0.0–1.0) into the 25→85 % band on
// our wire. Coalesces fractional updates so we only emit when the integer
// percent advances.
class ProgressMapper {
public:
    ProgressMapper(int band_start, int band_width)
        : band_start_(band_start), band_width_(band_width), last_emitted_(-1) {}

    void update(float progress) {
        const float clamped = std::clamp(progress, 0.0f, 1.0f);
        const int pct = band_start_ + static_cast<int>(clamped * band_width_);
        if (pct != last_emitted_) {
            emit_progress("separating", pct);
            last_emitted_ = pct;
        }
    }

private:
    int band_start_;
    int band_width_;
    int last_emitted_;
};

// One model over the whole input, on args.threads threads (see threaded.h).
Eigen::Tensor3dXf infer(const demucscpp::demucs_model& model, const Eigen::MatrixXf& audio,
                        int threads, ProgressMapper& mapper) {
    const SegmentInference one = [&model](const Eigen::MatrixXf& segment,
                                          const std::function<void(float, const std::string&)>& cb) {
        demucscpp::ProgressCallback progress = cb;
        return demucscpp::demucs_inference(model, segment, progress);
    };
    return threaded_inference(one, audio, threads, model.is_4sources ? 4 : 6,
                              [&mapper](float p) { mapper.update(p); });
}

InferenceResult run_htdemucs_ft(const SplitArgs& args, const Eigen::MatrixXf& audio) {
    // Quality-over-speed default: load all 4 fine-tuned models and use each
    // for its target stem, mirroring cli-apps/demucs_ft.cpp.
    emit_progress("loading_model", 5);

    std::array<demucscpp::demucs_model, 4> models{};
    for (std::size_t i = 0; i < 4; ++i) {
        const std::string path = find_ft_weights(args.model_path, kStemNames[i]);
        if (!demucscpp::load_demucs_model(path, &models[i])) {
            throw std::runtime_error("load_demucs_model failed: " + path);
        }
    }

    emit_progress("loading_audio", 15);

    // Each stem gets a 15 % slice of the 25→85 % band.
    constexpr int kBandStart = 25;
    constexpr int kBandPerStem = 15;

    Eigen::Tensor3dXf out_targets;
    bool out_initialized = false;

    for (std::size_t i = 0; i < 4; ++i) {
        ProgressMapper mapper(kBandStart + static_cast<int>(i) * kBandPerStem,
                              kBandPerStem);
        Eigen::Tensor3dXf stem_targets = infer(models[i], audio, args.threads, mapper);

        if (!out_initialized) {
            out_targets = Eigen::Tensor3dXf(stem_targets.dimension(0),
                                            stem_targets.dimension(1),
                                            stem_targets.dimension(2));
            out_initialized = true;
        }
        // Take only the corresponding stem channel from each fine-tuned model.
        out_targets.chip<0>(static_cast<int>(i)) =
            stem_targets.chip<0>(static_cast<int>(i));
    }

    emit_progress("writing_stems", 85);

    // Write stems at the requested device rate so they match the host and need
    // no second resample on import. Demucs always runs at 44100 internally.
    const int out_rate = args.output_sample_rate > 0
                             ? args.output_sample_rate
                             : demucscpp::SUPPORTED_SAMPLE_RATE;

    InferenceResult result;
    result.stem_names.assign(kStemNames.begin(), kStemNames.end());
    for (std::size_t i = 0; i < 4; ++i) {
        const std::string& name = kStemNames[i];
        Eigen::MatrixXf stereo(2, audio.cols());
        for (Eigen::Index s = 0; s < audio.cols(); ++s) {
            stereo(0, s) = out_targets(static_cast<int>(i), 0, s);
            stereo(1, s) = out_targets(static_cast<int>(i), 1, s);
        }
        const Eigen::MatrixXf out_stereo =
            resample_stereo(stereo, demucscpp::SUPPORTED_SAMPLE_RATE, out_rate);
        const std::filesystem::path out =
            std::filesystem::path(args.output_dir) / (name + ".wav");
        write_wav_file(out.string(), out_stereo, out_rate);
        result.stem_paths[name] = out.string();
    }

    emit_progress("complete", 100);
    return result;
}

InferenceResult run_htdemucs(const SplitArgs& args, const Eigen::MatrixXf& audio) {
    emit_progress("loading_model", 5);

    demucscpp::demucs_model model{};
    const std::string path = find_single_weights(args.model_path, "htdemucs");
    if (!demucscpp::load_demucs_model(path, &model)) {
        throw std::runtime_error("load_demucs_model failed: " + path);
    }

    emit_progress("loading_audio", 15);

    ProgressMapper mapper(25, 60);  // 25→85 %
    Eigen::Tensor3dXf out_targets = infer(model, audio, args.threads, mapper);

    emit_progress("writing_stems", 85);

    // Write stems at the requested device rate so they match the host and need
    // no second resample on import. Demucs always runs at 44100 internally.
    const int out_rate = args.output_sample_rate > 0
                             ? args.output_sample_rate
                             : demucscpp::SUPPORTED_SAMPLE_RATE;

    InferenceResult result;
    result.stem_names.assign(kStemNames.begin(), kStemNames.end());
    for (std::size_t i = 0; i < 4; ++i) {
        const std::string& name = kStemNames[i];
        Eigen::MatrixXf stereo(2, audio.cols());
        for (Eigen::Index s = 0; s < audio.cols(); ++s) {
            stereo(0, s) = out_targets(static_cast<int>(i), 0, s);
            stereo(1, s) = out_targets(static_cast<int>(i), 1, s);
        }
        const Eigen::MatrixXf out_stereo =
            resample_stereo(stereo, demucscpp::SUPPORTED_SAMPLE_RATE, out_rate);
        const std::filesystem::path out =
            std::filesystem::path(args.output_dir) / (name + ".wav");
        write_wav_file(out.string(), out_stereo, out_rate);
        result.stem_paths[name] = out.string();
    }

    emit_progress("complete", 100);
    return result;
}

}  // namespace

InferenceResult run_inference(const SplitArgs& args) {
    Eigen::MatrixXf audio =
        load_audio_file(args.input, demucscpp::SUPPORTED_SAMPLE_RATE);

    if (args.model_name == "htdemucs_ft") {
        return run_htdemucs_ft(args, audio);
    }
    if (args.model_name == "htdemucs") {
        return run_htdemucs(args, audio);
    }
    throw std::runtime_error(
        "unsupported model '" + args.model_name +
        "' (supported: htdemucs, htdemucs_ft)");
}

}  // namespace sas_stem_splitter
