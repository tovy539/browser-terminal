#pragma once

#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

// Audio (system capture + the optional ffmpeg/AAC sidecar) is compiled out by
// default. Enable with -DREMOTE_AUDIO=1; the build never links against ffmpeg.
#ifndef REMOTE_AUDIO
#define REMOTE_AUDIO 0
#endif

namespace lrd {

struct Frame {
    int width = 0;
    int height = 0;
    std::vector<uint8_t> bgr;  // tightly packed bgr24
};

class ScreenSource {
public:
    virtual ~ScreenSource() = default;
    virtual int width() const = 0;
    virtual int height() const = 0;
    virtual int origin_x() const { return 0; }
    virtual int origin_y() const { return 0; }
    virtual bool grab(Frame& frame) = 0;
};

class AudioSource {
public:
    virtual ~AudioSource() = default;
    virtual int sample_rate() const { return 48000; }
    virtual int channels() const { return 2; }
    // Interleaved s16. Returns frame count, 0 if nothing yet, <0 on failure.
    virtual int read(std::vector<int16_t>& interleaved, int max_frames) = 0;
};

class InputBackend {
public:
    virtual ~InputBackend() = default;
    virtual void set_mapping(int view_w, int view_h, int dev_w, int dev_h, int ox, int oy);
    virtual void mouse(int x, int y, int button, int action) { (void)x; (void)y; (void)button; (void)action; }
    virtual void key(uint32_t keysym, int action, int modifiers) {
        (void)keysym;
        (void)action;
        (void)modifiers;
    }

protected:
    int view_w_ = 1, view_h_ = 1, dev_w_ = 1, dev_h_ = 1, ox_ = 0, oy_ = 0;
    mutable std::mutex map_mu_;
    void to_device(int x, int y, int& dx, int& dy) const;
};

class ClipboardBackend {
public:
    virtual ~ClipboardBackend() = default;
    virtual std::string get() { return {}; }
    virtual void set(const std::string& text) { (void)text; }
};

struct Sources {
    std::unique_ptr<ScreenSource> screen;
    std::unique_ptr<AudioSource> audio;
    std::unique_ptr<InputBackend> input;
    std::unique_ptr<ClipboardBackend> clipboard;
};

// Per-frame pre-filter applied after scaling to the transmission size and
// before BGR -> I420. It never changes the capture/device resolution.
struct VideoFilter {
    uint8_t color_mode = 0;  // 0=full, 1=grayscale, 2=low color (posterize)
    uint8_t brightness = 50; // 0..100, 50 = neutral
    uint8_t contrast = 50;
    uint8_t saturation = 50;

    bool identity() const {
        return color_mode == 0 && brightness == 50 && contrast == 50 && saturation == 50;
    }
};

class PatternScreen : public ScreenSource {
public:
    PatternScreen(int width, int height, int fps);
    int width() const override { return width_; }
    int height() const override { return height_; }
    bool grab(Frame& frame) override;

private:
    int width_, height_, fps_, tick_ = 0;
};

class ToneAudio : public AudioSource {
public:
    int read(std::vector<int16_t>& interleaved, int max_frames) override;

private:
    double phase_ = 0;
};

class VideoEncoder {
public:
    VideoEncoder(int width, int height, int fps, int bitrate_kbps, const std::string& preset);
    ~VideoEncoder();
    int width() const { return width_; }
    int height() const { return height_; }
    void request_keyframe();
    // Recreate the x264 encoder with new transmission parameters. Safe to
    // call while encode() runs on another thread; the next frame is an IDR.
    bool reconfigure(int width, int height, int fps, int bitrate_kbps, const std::string& preset);
    // Encode one BGR frame. Appends Annex-B packets. Returns false on a hard failure.
    bool encode(const uint8_t* bgr, int src_w, int src_h, std::vector<std::vector<uint8_t>>& packets,
                const VideoFilter& filter = VideoFilter{});
    std::vector<uint8_t> extradata() const;
    bool ok() const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
    int width_ = 0, height_ = 0;
    std::vector<uint8_t> extradata_;
};

class AudioEncoder {
public:
    // ffmpeg on PATH encodes PCM to ADTS. Null when it cannot be started.
    static std::unique_ptr<AudioEncoder> open(int sample_rate, int channels, int bitrate_kbps, std::string& err);
    ~AudioEncoder();
    void encode(const int16_t* interleaved, int frames, std::vector<std::vector<uint8_t>>& adts);

private:
    struct Impl;
    explicit AudioEncoder(std::unique_ptr<Impl> impl);
    std::unique_ptr<Impl> impl_;
};

bool annexb_is_keyframe(const uint8_t* data, size_t len);

}  // namespace lrd
