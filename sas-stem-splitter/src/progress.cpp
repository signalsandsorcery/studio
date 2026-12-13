#include "progress.h"

#include <iostream>
#include <nlohmann/json.hpp>

namespace sas_stem_splitter {

namespace {

// One line in one write, starting on a fresh line: separation threads print
// their own diagnostics to stdout in pieces, so a line written in pieces could
// be split by one of them, and one of their unfinished lines could precede it.
// The leading newline ends any such line first (readers skip blank lines).
void write_line(std::ostream& out, const std::string& json) {
    out << ("\n" + json + "\n") << std::flush;
}

}  // namespace

void emit_ping(const std::string& version) {
    nlohmann::json j = {
        {"type", "ping"},
        {"status", "ok"},
        {"version", version},
    };
    write_line(std::cout, j.dump());
}

void emit_progress(const std::string& stage, int percent) {
    nlohmann::json j = {
        {"type", "progress"},
        {"stage", stage},
        {"percent", percent},
    };
    write_line(std::cout, j.dump());
}

void emit_error(const std::string& code, const std::string& message,
                const std::string& severity) {
    nlohmann::json j = {
        {"type", "error"},
        {"code", code},
        {"message", message},
        {"severity", severity},
    };
    write_line(std::cerr, j.dump());
}

void emit_result_json(const std::string& json_payload) {
    write_line(std::cout, json_payload);
}

}  // namespace sas_stem_splitter
