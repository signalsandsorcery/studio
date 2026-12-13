#pragma once

#include <string>
#include <vector>

namespace sas_stem_splitter {

struct SplitArgs {
    std::string input;
    std::string output_dir;
    std::string model_name = "htdemucs_ft";  // default — quality over speed
    std::string model_path;                   // dir holding ggml weights
    // Sample rate to WRITE the output stems at. 0 = passthrough (the model's
    // native 44100 Hz). Set to the host device rate so stems match the system
    // and don't need a second resample on import (SimpleLoopPlayer plays 1:1
    // against the device clock with no resampling). Demucs always runs its
    // inference at 44100 Hz internally; this only affects the written files.
    int output_sample_rate = 0;
    // Threads for separation: the input is cut into this many overlapping
    // segments, separated in parallel (bounded by the input length). 1 = the
    // whole input in one pass, unchanged.
    int threads = 1;
};

// Parses argv into SplitArgs. Throws std::invalid_argument with a human
// message on missing/unknown flags. Caller maps to emit_error envelopes.
SplitArgs parse_split_args(const std::vector<std::string>& argv);

int cmd_ping();

int cmd_split(const SplitArgs& args);

}  // namespace sas_stem_splitter
