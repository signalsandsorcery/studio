#pragma once

#include <string>

namespace sas_stem_splitter {

// JSON event emitters — write line-delimited JSON and flush so the parent
// process (Electron's stem-split-service.ts) sees output in real time.
//
// The wire contract preserved here matches what the prior Python binary
// emitted, so consumer code continues to parse without changes.

void emit_ping(const std::string& version);

void emit_progress(const std::string& stage, int percent);

void emit_error(const std::string& code, const std::string& message,
                const std::string& severity = "fatal");

// Emits the terminal "stem-split" success event, including the stem-name →
// output-file-path map. Caller passes a pre-built JSON object to avoid this
// header pulling in nlohmann/json.
void emit_result_json(const std::string& json_payload);

}  // namespace sas_stem_splitter
