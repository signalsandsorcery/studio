#include "audio_io.h"

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <filesystem>
#include <vector>

extern "C" {
#include "samplerate.h"
}

#define DR_WAV_IMPLEMENTATION
#include "dr_wav.h"

#define DR_FLAC_IMPLEMENTATION
#include "dr_flac.h"

#define MINIMP3_IMPLEMENTATION
#define MINIMP3_FLOAT_OUTPUT
#include "minimp3.h"

// stb_vorbis.c is a single-file library — including it here drops both the
// declarations and implementation into this translation unit.
#include "stb_vorbis.c"

namespace sas_stem_splitter {

namespace {

std::string lower_extension(const std::string& path) {
    auto dot = path.rfind('.');
    if (dot == std::string::npos) return "";
    std::string ext = path.substr(dot);
    std::transform(ext.begin(), ext.end(), ext.begin(),
                   [](unsigned char c) { return std::tolower(c); });
    return ext;
}

// Convert interleaved float samples → planar stereo Eigen matrix at the target
// sample rate. Mono input is duplicated to both channels.
Eigen::MatrixXf finalize(const std::vector<float>& interleaved, int channels,
                         int input_rate, int target_rate) {
    if (channels != 1 && channels != 2) {
        throw AudioLoadError{"UNSUPPORTED_CHANNELS",
                             "Only mono or stereo audio is supported (got " +
                                 std::to_string(channels) + " channels)"};
    }

    const std::size_t frames = interleaved.size() / static_cast<std::size_t>(channels);

    // Split into stereo planar at the input rate first.
    std::vector<float> left(frames);
    std::vector<float> right(frames);
    if (channels == 1) {
        for (std::size_t i = 0; i < frames; ++i) {
            left[i] = interleaved[i];
            right[i] = interleaved[i];
        }
    } else {
        for (std::size_t i = 0; i < frames; ++i) {
            left[i] = interleaved[2 * i];
            right[i] = interleaved[2 * i + 1];
        }
    }

    if (input_rate != target_rate) {
        // Re-interleave for libsamplerate (it works on interleaved buffers).
        std::vector<float> stereo_in(frames * 2);
        for (std::size_t i = 0; i < frames; ++i) {
            stereo_in[2 * i] = left[i];
            stereo_in[2 * i + 1] = right[i];
        }
        const double ratio = static_cast<double>(target_rate) / input_rate;
        const std::size_t out_frames =
            static_cast<std::size_t>(static_cast<double>(frames) * ratio + 1.0);
        std::vector<float> stereo_out(out_frames * 2);

        SRC_DATA data{};
        data.data_in = stereo_in.data();
        data.data_out = stereo_out.data();
        data.input_frames = static_cast<long>(frames);
        data.output_frames = static_cast<long>(out_frames);
        data.src_ratio = ratio;
        data.end_of_input = 1;

        const int err = src_simple(&data, SRC_SINC_MEDIUM_QUALITY, 2);
        if (err != 0) {
            throw AudioLoadError{"RESAMPLE_FAILED", src_strerror(err)};
        }

        const std::size_t produced = static_cast<std::size_t>(data.output_frames_gen);
        Eigen::MatrixXf out(2, produced);
        for (std::size_t i = 0; i < produced; ++i) {
            out(0, i) = stereo_out[2 * i];
            out(1, i) = stereo_out[2 * i + 1];
        }
        return out;
    }

    Eigen::MatrixXf out(2, frames);
    for (std::size_t i = 0; i < frames; ++i) {
        out(0, i) = left[i];
        out(1, i) = right[i];
    }
    return out;
}

Eigen::MatrixXf load_wav(const std::string& path, int target_rate) {
    drwav wav;
    if (!drwav_init_file(&wav, path.c_str(), nullptr)) {
        throw AudioLoadError{"AUDIO_DECODE_FAILED", "drwav_init_file failed"};
    }
    std::vector<float> interleaved(static_cast<std::size_t>(wav.totalPCMFrameCount) * wav.channels);
    const drwav_uint64 frames_read =
        drwav_read_pcm_frames_f32(&wav, wav.totalPCMFrameCount, interleaved.data());
    const int channels = static_cast<int>(wav.channels);
    const int input_rate = static_cast<int>(wav.sampleRate);
    drwav_uninit(&wav);
    if (frames_read == 0) {
        throw AudioLoadError{"AUDIO_DECODE_FAILED",
                             "drwav read 0 frames from " + path};
    }
    interleaved.resize(static_cast<std::size_t>(frames_read) * channels);
    return finalize(interleaved, channels, input_rate, target_rate);
}

Eigen::MatrixXf load_flac(const std::string& path, int target_rate) {
    drflac* pflac = drflac_open_file(path.c_str(), nullptr);
    if (!pflac) {
        throw AudioLoadError{"AUDIO_DECODE_FAILED", "drflac_open_file failed"};
    }
    std::vector<float> interleaved(static_cast<std::size_t>(pflac->totalPCMFrameCount) * pflac->channels);
    const drflac_uint64 frames_read =
        drflac_read_pcm_frames_f32(pflac, pflac->totalPCMFrameCount, interleaved.data());
    const int channels = static_cast<int>(pflac->channels);
    const int input_rate = static_cast<int>(pflac->sampleRate);
    drflac_close(pflac);
    if (frames_read == 0) {
        throw AudioLoadError{"AUDIO_DECODE_FAILED",
                             "drflac read 0 frames from " + path};
    }
    interleaved.resize(static_cast<std::size_t>(frames_read) * channels);
    return finalize(interleaved, channels, input_rate, target_rate);
}

Eigen::MatrixXf load_mp3(const std::string& path, int target_rate) {
    // Read the whole file into memory then decode frame-by-frame with
    // minimp3's streaming decoder. mp3 metadata isn't standardized enough to
    // pre-allocate exactly, so we grow as we go.
    FILE* f = std::fopen(path.c_str(), "rb");
    if (!f) {
        throw AudioLoadError{"INPUT_NOT_FOUND", "fopen failed: " + path};
    }
    std::fseek(f, 0, SEEK_END);
    const long fsize = std::ftell(f);
    std::fseek(f, 0, SEEK_SET);
    if (fsize <= 0) {
        std::fclose(f);
        throw AudioLoadError{"AUDIO_DECODE_FAILED", "empty mp3 file: " + path};
    }
    std::vector<std::uint8_t> bytes(static_cast<std::size_t>(fsize));
    if (std::fread(bytes.data(), 1, bytes.size(), f) != bytes.size()) {
        std::fclose(f);
        throw AudioLoadError{"AUDIO_DECODE_FAILED", "fread failed: " + path};
    }
    std::fclose(f);

    mp3dec_t dec;
    mp3dec_init(&dec);

    std::vector<float> interleaved;
    interleaved.reserve(bytes.size());

    int channels = 0;
    int input_rate = 0;
    std::size_t offset = 0;
    while (offset < bytes.size()) {
        mp3dec_frame_info_t info{};
        float pcm[MINIMP3_MAX_SAMPLES_PER_FRAME];
        const int samples = mp3dec_decode_frame(
            &dec, bytes.data() + offset,
            static_cast<int>(bytes.size() - offset), pcm, &info);
        if (info.frame_bytes == 0) break;  // no more frames
        offset += static_cast<std::size_t>(info.frame_bytes);
        if (samples == 0) continue;  // header-only frame
        if (channels == 0) {
            channels = info.channels;
            input_rate = info.hz;
        }
        const std::size_t to_copy =
            static_cast<std::size_t>(samples) * static_cast<std::size_t>(info.channels);
        interleaved.insert(interleaved.end(), pcm, pcm + to_copy);
    }

    if (interleaved.empty() || channels == 0) {
        throw AudioLoadError{"AUDIO_DECODE_FAILED",
                             "no decodable mp3 frames in " + path};
    }
    return finalize(interleaved, channels, input_rate, target_rate);
}

Eigen::MatrixXf load_ogg(const std::string& path, int target_rate) {
    int channels = 0;
    int input_rate = 0;
    short* output = nullptr;
    const int samples =
        stb_vorbis_decode_filename(path.c_str(), &channels, &input_rate, &output);
    if (samples <= 0 || !output) {
        if (output) free(output);
        throw AudioLoadError{"AUDIO_DECODE_FAILED",
                             "stb_vorbis_decode_filename failed: " + path};
    }
    const std::size_t total = static_cast<std::size_t>(samples) *
                              static_cast<std::size_t>(channels);
    std::vector<float> interleaved(total);
    for (std::size_t i = 0; i < total; ++i) {
        interleaved[i] = static_cast<float>(output[i]) / 32768.0f;
    }
    free(output);
    return finalize(interleaved, channels, input_rate, target_rate);
}

}  // namespace

Eigen::MatrixXf load_audio_file(const std::string& path, int target_sample_rate) {
    if (!std::filesystem::exists(path)) {
        throw AudioLoadError{"INPUT_NOT_FOUND", "input file not found: " + path};
    }

    const std::string ext = lower_extension(path);
    if (ext == ".wav") return load_wav(path, target_sample_rate);
    if (ext == ".flac") return load_flac(path, target_sample_rate);
    if (ext == ".mp3") return load_mp3(path, target_sample_rate);
    if (ext == ".ogg") return load_ogg(path, target_sample_rate);
    if (ext == ".m4a") {
        throw AudioLoadError{
            "UNSUPPORTED_FORMAT",
            ".m4a / AAC inputs are not supported by this build. Convert to "
            ".wav, .flac, .mp3, or .ogg first."};
    }
    throw AudioLoadError{"UNSUPPORTED_FORMAT",
                         "unsupported extension '" + ext + "' for " + path};
}

void write_wav_file(const std::string& path, const Eigen::MatrixXf& stereo,
                    int sample_rate) {
    if (stereo.rows() != 2) {
        throw AudioLoadError{"OUTPUT_WRITE_FAILED",
                             "expected 2-channel stereo for WAV write"};
    }
    drwav_data_format format{};
    format.container = drwav_container_riff;
    format.format = DR_WAVE_FORMAT_IEEE_FLOAT;
    format.channels = 2;
    format.sampleRate = static_cast<drwav_uint32>(sample_rate);
    format.bitsPerSample = 32;

    drwav wav;
    if (!drwav_init_file_write(&wav, path.c_str(), &format, nullptr)) {
        throw AudioLoadError{"OUTPUT_WRITE_FAILED",
                             "drwav_init_file_write failed: " + path};
    }
    const drwav_uint64 frames = static_cast<drwav_uint64>(stereo.cols());
    std::vector<float> interleaved(frames * 2);
    for (drwav_uint64 i = 0; i < frames; ++i) {
        interleaved[2 * i] = stereo(0, static_cast<Eigen::Index>(i));
        interleaved[2 * i + 1] = stereo(1, static_cast<Eigen::Index>(i));
    }
    const drwav_uint64 written =
        drwav_write_pcm_frames(&wav, frames, interleaved.data());
    drwav_uninit(&wav);
    if (written != frames) {
        throw AudioLoadError{"OUTPUT_WRITE_FAILED",
                             "drwav wrote " + std::to_string(written) +
                                 " of " + std::to_string(frames) + " frames"};
    }
}

Eigen::MatrixXf resample_stereo(const Eigen::MatrixXf& stereo, int input_rate,
                                int target_rate) {
    if (input_rate == target_rate || stereo.cols() == 0) {
        return stereo;
    }
    if (stereo.rows() != 2) {
        throw AudioLoadError{"RESAMPLE_FAILED",
                             "expected 2-channel stereo for resample"};
    }

    const std::size_t frames = static_cast<std::size_t>(stereo.cols());

    // Interleave for libsamplerate (it works on interleaved buffers).
    std::vector<float> in(frames * 2);
    for (std::size_t i = 0; i < frames; ++i) {
        in[2 * i] = stereo(0, static_cast<Eigen::Index>(i));
        in[2 * i + 1] = stereo(1, static_cast<Eigen::Index>(i));
    }

    const double ratio =
        static_cast<double>(target_rate) / static_cast<double>(input_rate);
    const std::size_t out_frames =
        static_cast<std::size_t>(static_cast<double>(frames) * ratio + 1.0);
    std::vector<float> out(out_frames * 2);

    SRC_DATA data{};
    data.data_in = in.data();
    data.data_out = out.data();
    data.input_frames = static_cast<long>(frames);
    data.output_frames = static_cast<long>(out_frames);
    data.src_ratio = ratio;
    data.end_of_input = 1;

    const int err = src_simple(&data, SRC_SINC_MEDIUM_QUALITY, 2);
    if (err != 0) {
        throw AudioLoadError{"RESAMPLE_FAILED", src_strerror(err)};
    }

    const std::size_t produced = static_cast<std::size_t>(data.output_frames_gen);
    Eigen::MatrixXf res(2, static_cast<Eigen::Index>(produced));
    for (std::size_t i = 0; i < produced; ++i) {
        res(0, static_cast<Eigen::Index>(i)) = out[2 * i];
        res(1, static_cast<Eigen::Index>(i)) = out[2 * i + 1];
    }
    return res;
}

}  // namespace sas_stem_splitter
