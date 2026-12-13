#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

#include "cli.h"
#include "progress.h"

int main(int argc, char** argv) {
    if (argc < 2) {
        sas_stem_splitter::emit_error(
            "USAGE",
            "usage: sas-stem-splitter <ping|split> [args...]");
        return 1;
    }

    const std::string subcommand = argv[1];
    std::vector<std::string> rest;
    rest.reserve(argc - 2);
    for (int i = 2; i < argc; ++i) {
        rest.emplace_back(argv[i]);
    }

    if (subcommand == "ping") {
        return sas_stem_splitter::cmd_ping();
    }
    if (subcommand == "split") {
        sas_stem_splitter::SplitArgs parsed;
        try {
            parsed = sas_stem_splitter::parse_split_args(rest);
        } catch (const std::invalid_argument& e) {
            sas_stem_splitter::emit_error("BAD_ARGS", e.what());
            return 1;
        }
        return sas_stem_splitter::cmd_split(parsed);
    }
    sas_stem_splitter::emit_error(
        "UNKNOWN_SUBCOMMAND",
        "unknown subcommand '" + subcommand + "' (expected: ping, split)");
    return 1;
}
