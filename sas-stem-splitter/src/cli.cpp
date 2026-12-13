#include "cli.h"

#include <cstdlib>
#include <filesystem>
#include <nlohmann/json.hpp>
#include <stdexcept>

#include "audio_io.h"
#include "inference.h"
#include "progress.h"

namespace sas_stem_splitter {

namespace {
constexpr const char* kVersion = "0.2.0";
}

SplitArgs parse_split_args(const std::vector<std::string>& argv) {
    SplitArgs args;

    auto require_value = [&](std::size_t i, const std::string& flag) {
        if (i + 1 >= argv.size()) {
            throw std::invalid_argument(flag + " requires a value");
        }
        return argv[i + 1];
    };

    for (std::size_t i = 0; i < argv.size(); ++i) {
        const std::string& a = argv[i];
        if (a == "--input") {
            args.input = require_value(i, a);
            ++i;
        } else if (a == "--output-dir") {
            args.output_dir = require_value(i, a);
            ++i;
        } else if (a == "--model") {
            args.model_name = require_value(i, a);
            ++i;
        } else if (a == "--model-path") {
            args.model_path = require_value(i, a);
            ++i;
        } else if (a == "--output-sample-rate") {
            const std::string v = require_value(i, a);
            ++i;
            try {
                args.output_sample_rate = std::stoi(v);
            } catch (const std::exception&) {
                throw std::invalid_argument(
                    "--output-sample-rate requires an integer (got '" + v + "')");
            }
            if (args.output_sample_rate < 0) {
                throw std::invalid_argument(
                    "--output-sample-rate must be >= 0 (0 = passthrough)");
            }
            if (args.output_sample_rate > 384000) {
                throw std::invalid_argument(
                    "--output-sample-rate must be <= 384000 Hz");
            }
        } else if (a == "--threads") {
            const std::string v = require_value(i, a);
            ++i;
            try {
                std::size_t used = 0;
                args.threads = std::stoi(v, &used);
                if (used != v.size()) throw std::invalid_argument(v);
            } catch (const std::exception&) {
                throw std::invalid_argument("--threads requires an integer (got '" + v + "')");
            }
            if (args.threads < 1 || args.threads > 64) {
                throw std::invalid_argument("--threads must be between 1 and 64");
            }
        } else {
            throw std::invalid_argument("unknown flag: " + a);
        }
    }

    if (args.input.empty()) {
        throw std::invalid_argument("--input is required");
    }
    if (args.output_dir.empty()) {
        throw std::invalid_argument("--output-dir is required");
    }
    if (args.model_path.empty()) {
        // Fallback to env var so ad-hoc invocations don't have to repeat the
        // path on every call.
        const char* env = std::getenv("SAS_STEM_SPLITTER_MODEL_PATH");
        if (env && *env) {
            args.model_path = env;
        } else {
            throw std::invalid_argument(
                "--model-path is required (or set SAS_STEM_SPLITTER_MODEL_PATH)");
        }
    }
    return args;
}

int cmd_ping() {
    emit_ping(kVersion);
    return 0;
}

int cmd_split(const SplitArgs& args) {
    // Validate the input BEFORE loading ~320MB of model weights — a missing
    // file used to surface only after the slowest step (STEM-013).
    if (!std::filesystem::exists(args.input)) {
        emit_error("INPUT_NOT_FOUND", "input file not found: " + args.input);
        return 1;
    }

    try {
        std::filesystem::create_directories(args.output_dir);
    } catch (const std::exception& e) {
        emit_error("OUTPUT_WRITE_FAILED",
                   std::string("create_directories failed: ") + e.what());
        return 1;
    }

    InferenceResult result;
    try {
        result = run_inference(args);
    } catch (const AudioLoadError& e) {
        emit_error(e.code, e.message);
        return 1;
    } catch (const std::exception& e) {
        emit_error("INFERENCE_FAILED", e.what());
        return 1;
    }

    nlohmann::json stems_obj = nlohmann::json::object();
    for (const auto& [name, path] : result.stem_paths) {
        stems_obj[name] = path;
    }
    nlohmann::json final_event = {
        {"type", "stem-split"},
        {"success", true},
        {"stems", stems_obj},
        {"model", args.model_name},
        {"stem_names", result.stem_names},
    };
    emit_result_json(final_event.dump());
    return 0;
}

}  // namespace sas_stem_splitter
