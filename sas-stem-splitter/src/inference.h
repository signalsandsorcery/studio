#pragma once

#include <map>
#include <string>
#include <vector>

namespace sas_stem_splitter {

struct SplitArgs;  // forward decl from cli.h

struct InferenceResult {
    std::vector<std::string> stem_names;          // ["drums","bass","other","vocals"]
    std::map<std::string, std::string> stem_paths;  // name → on-disk WAV path
};

// Loads the requested demucs model, runs inference on the input audio, and
// writes per-stem WAVs into args.output_dir.
//
// Throws sas_stem_splitter::AudioLoadError or std::runtime_error on failure.
InferenceResult run_inference(const SplitArgs& args);

}  // namespace sas_stem_splitter
