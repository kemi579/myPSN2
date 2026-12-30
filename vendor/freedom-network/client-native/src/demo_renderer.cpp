/*
 * ps5-native-app-boilerplate - CPU VideoOut demonstration implementation.
 * Copyright (C) 2026 BlackBearReloaded
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Provides the bounded drawing surface and PS5 presentation loop used by the
 * editable starter application.
 */

#include "demo_renderer.hpp"

extern "C" {
#include "puff.h"
}

#include <array>
#include <cstddef>
#include <cstdint>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <memory>
#include <new>
#include <span>
#include <string_view>
#include <utility>

extern "C"
{
    std::size_t sceKernelGetDirectMemorySize();
    int sceKernelAllocateDirectMemory(std::int64_t search_start, std::int64_t search_end,
                                      std::size_t length, std::size_t alignment, int memory_type,
                                      std::int64_t *physical_address);
    int sceKernelMapDirectMemory(void **address, std::size_t length, int protection, int flags,
                                 std::int64_t physical_address, std::size_t alignment);
    int sceKernelSendNotificationRequest(std::uint32_t device, void *request, std::size_t size,
                                         int blocking);
    int sceKernelUsleep(std::uint32_t microseconds);
    int sceKernelDebugOutText(int channel, const char *message);
    int sceSystemServiceHideSplashScreen();
    int sceUserServiceInitialize(void *params);
    int sceUserServiceGetForegroundUser(std::int32_t *user_id);
    int sceUserServiceGetInitialUser(std::int32_t *user_id);
    int scePadInit();
    int scePadOpen(std::int32_t user_id, std::int32_t type, std::int32_t index,
                   const void *param);
    int scePadReadState(std::int32_t handle, void *data);
    int open(const char *path, int flags, ...);
    long read(int descriptor, void *buffer, std::size_t size);
    int close(int descriptor);
    int sceVideoOutOpen(std::int32_t user_id, std::int32_t bus_type, std::int32_t index,
                        const void *param);
    int sceVideoOutSetFlipRate(std::int32_t handle, std::int32_t rate);
    int sceVideoOutSubmitFlip(std::int32_t handle, std::int32_t buffer_index,
                              std::uint32_t flip_mode, std::int64_t flip_argument);
    int sceVideoOutWaitVblank(std::int32_t handle);
    bool ps5ObserveOwnedAllocation(const void *address) noexcept;
}

namespace ps5::demo
{
namespace
{
constexpr unsigned frame_width = 1920;
constexpr unsigned frame_height = 1080;
constexpr std::size_t frame_bytes = 0x1000000;
constexpr std::size_t memory_bytes = frame_bytes * 4;
constexpr std::size_t memory_alignment = 0x200000;
constexpr int memory_type_wc_garlic = 3;
constexpr int map_protection = 0x33;
constexpr std::uint64_t pixel_format_rgba8_srgb = UINT64_C(0x8000000022000000);
bool surface_loaded = false;
constexpr std::size_t font_width = 24;
constexpr std::size_t font_height = 40;
std::array<std::uint8_t, 95 * font_width * font_height> font_atlas{};
bool font_loaded = false;

void trace_stage(const char *stage, int value = 0) noexcept
{
    char message[128];
    const auto seconds = static_cast<long long>(std::time(nullptr));
    std::snprintf(message, sizeof(message), "[FreedomNative] %lld %s %d\n",
                  seconds, stage, value);
    (void)sceKernelDebugOutText(0, message);
    std::FILE *file = std::fopen("/data/freedom/native-title.log", "a");
    if (file != nullptr)
    {
        std::fprintf(file, "%lld %s %d\n", seconds, stage, value);
        std::fclose(file);
    }
}

std::uint32_t adler32(const std::uint8_t *bytes, std::size_t length) noexcept
{
    std::uint32_t a = 1, b = 0;
    while (length)
    {
        const auto chunk = length > 5552 ? 5552 : length;
        for (std::size_t index = 0; index < chunk; ++index)
        {
            a += bytes[index];
            b += a;
        }
        a %= 65521;
        b %= 65521;
        bytes += chunk;
        length -= chunk;
    }
    return (b << 16) | a;
}

bool load_surface_into(void *destination, void *scratch, const char *path) noexcept
{
    const int fd = open(path, 0);
    trace_stage("surface-open", fd);
    if (fd < 0)
    {
        trace_stage("surface-errno", errno);
        return false;
    }
    std::size_t done = 0;
    while (done < frame_bytes)
    {
        const long count = read(fd, static_cast<std::uint8_t *>(scratch) + done,
                                frame_bytes - done);
        if (count <= 0) break;
        done += static_cast<std::size_t>(count);
    }
    (void)close(fd);
    trace_stage("surface-bytes", static_cast<int>(done));
    const auto *input = static_cast<const std::uint8_t *>(scratch);
    if (done < 9 || std::memcmp(input, "FDT1", 4) != 0) return false;
    const std::uint32_t expected = static_cast<std::uint32_t>(input[4]) |
        (static_cast<std::uint32_t>(input[5]) << 8) |
        (static_cast<std::uint32_t>(input[6]) << 16) |
        (static_cast<std::uint32_t>(input[7]) << 24);
    unsigned long output_length = frame_bytes;
    unsigned long input_length = static_cast<unsigned long>(done - 8);
    const int unpacked = puff(static_cast<unsigned char *>(destination), &output_length,
                              input + 8, &input_length);
    trace_stage("surface-inflate", unpacked);
    return unpacked == 0 && output_length == frame_bytes &&
           input_length == done - 8 &&
           adler32(static_cast<const std::uint8_t *>(destination), frame_bytes) == expected;
}

void load_font_atlas() noexcept
{
    const int fd = open("/app0/assets/font.bin", 0);
    if (fd < 0) return;
    std::size_t done = 0;
    while (done < font_atlas.size())
    {
        const long count = read(fd, font_atlas.data() + done, font_atlas.size() - done);
        if (count <= 0) break;
        done += static_cast<std::size_t>(count);
    }
    (void)close(fd);
    font_loaded = done == font_atlas.size();
    trace_stage("font-bytes", static_cast<int>(done));
}

struct VideoBuffer
{
    void *data;
    void *metadata;
    void *reserved0;
    void *reserved1;
};

struct VideoAttribute
{
    std::uint8_t reserved[80];
};

extern "C" void sceVideoOutSetBufferAttribute2(VideoAttribute *attribute,
                                               std::uint64_t pixel_format,
                                               std::uint32_t tiling_mode, std::uint32_t width,
                                               std::uint32_t height, std::uint64_t option,
                                               std::uint32_t dcc_control,
                                               std::uint64_t dcc_clear_color);
extern "C" int sceVideoOutRegisterBuffers2(std::int32_t handle, std::int32_t set_index,
                                           std::int32_t buffer_index_start, VideoBuffer *buffers,
                                           std::int32_t buffer_count, VideoAttribute *attribute,
                                           std::int32_t category, void *option);

struct NotificationRequest
{
    std::uint8_t reserved[45];
    char message[3075];
};

struct Glyph
{
    char character;
    std::array<std::uint8_t, 7> rows;
};

constexpr std::array<Glyph, 37> glyphs{{
    {' ', {0, 0, 0, 0, 0, 0, 0}},        {'0', {14, 17, 19, 21, 25, 17, 14}},
    {'1', {4, 12, 4, 4, 4, 4, 14}},      {'2', {14, 17, 1, 2, 4, 8, 31}},
    {'3', {30, 1, 1, 14, 1, 1, 30}},     {'4', {2, 6, 10, 18, 31, 2, 2}},
    {'5', {31, 16, 16, 30, 1, 1, 30}},   {'6', {14, 16, 16, 30, 17, 17, 14}},
    {'7', {31, 1, 2, 4, 8, 8, 8}},       {'8', {14, 17, 17, 14, 17, 17, 14}},
    {'9', {14, 17, 17, 15, 1, 1, 14}},   {'A', {14, 17, 17, 31, 17, 17, 17}},
    {'B', {30, 17, 17, 30, 17, 17, 30}}, {'C', {14, 17, 16, 16, 16, 17, 14}},
    {'D', {30, 17, 17, 17, 17, 17, 30}}, {'E', {31, 16, 16, 30, 16, 16, 31}},
    {'F', {31, 16, 16, 30, 16, 16, 16}}, {'G', {14, 17, 16, 23, 17, 17, 14}},
    {'H', {17, 17, 17, 31, 17, 17, 17}}, {'I', {31, 4, 4, 4, 4, 4, 31}},
    {'J', {7, 2, 2, 2, 18, 18, 12}},     {'K', {17, 18, 20, 24, 20, 18, 17}},
    {'L', {16, 16, 16, 16, 16, 16, 31}}, {'M', {17, 27, 21, 21, 17, 17, 17}},
    {'N', {17, 25, 21, 19, 17, 17, 17}}, {'O', {14, 17, 17, 17, 17, 17, 14}},
    {'P', {30, 17, 17, 30, 16, 16, 16}}, {'Q', {14, 17, 17, 17, 21, 18, 13}},
    {'R', {30, 17, 17, 30, 20, 18, 17}}, {'S', {15, 16, 16, 14, 1, 1, 30}},
    {'T', {31, 4, 4, 4, 4, 4, 4}},       {'U', {17, 17, 17, 17, 17, 17, 14}},
    {'V', {17, 17, 17, 17, 17, 10, 4}},  {'W', {17, 17, 17, 21, 21, 21, 10}},
    {'X', {17, 17, 10, 4, 10, 17, 17}},  {'Y', {17, 17, 10, 4, 4, 4, 4}},
    {'Z', {31, 1, 2, 4, 8, 16, 31}},
}};

class File final
{
  public:
    explicit File(int descriptor = -1) noexcept : descriptor_{descriptor}
    {
    }

    ~File()
    {
        reset();
    }

    File(const File &) = delete;
    File &operator=(const File &) = delete;

    File(File &&other) noexcept : descriptor_{std::exchange(other.descriptor_, -1)}
    {
    }

    File &operator=(File &&other) noexcept
    {
        if (this != &other)
        {
            reset();
            descriptor_ = std::exchange(other.descriptor_, -1);
        }
        return *this;
    }

    [[nodiscard]] bool valid() const noexcept
    {
        return descriptor_ >= 0;
    }

    [[nodiscard]] int get() const noexcept
    {
        return descriptor_;
    }

  private:
    void reset() noexcept
    {
        if (descriptor_ >= 0)
        {
            (void)close(descriptor_);
            descriptor_ = -1;
        }
    }

    int descriptor_;
};

class LifetimeProbe final
{
  public:
    explicit LifetimeProbe(bool &destroyed) noexcept : destroyed_{&destroyed}
    {
    }

    ~LifetimeProbe()
    {
        *destroyed_ = true;
    }

    LifetimeProbe(const LifetimeProbe &) = delete;
    LifetimeProbe &operator=(const LifetimeProbe &) = delete;

  private:
    bool *destroyed_;
};

NotificationRequest notification{};

void copy_message(std::span<char> destination, std::string_view source) noexcept
{
    if (destination.empty())
        return;

    const std::size_t count =
        source.size() < destination.size() - 1 ? source.size() : destination.size() - 1;
    for (std::size_t index = 0; index < count; ++index)
        destination[index] = source[index];
    destination[count] = '\0';
}

void notify(std::string_view message) noexcept
{
    copy_message(std::span{notification.message}, message);
    (void)sceKernelSendNotificationRequest(0, &notification, sizeof(notification), 0);
}

[[nodiscard]] bool verify_unique_ownership() noexcept
{
    bool destroyed = false;
    {
        std::unique_ptr<LifetimeProbe> probe{new (std::nothrow_t{}) LifetimeProbe{destroyed}};
        if (!ps5ObserveOwnedAllocation(probe.get()))
            return false;
    }
    return destroyed;
}

[[noreturn]] void halt(std::string_view message) noexcept
{
    notify(message);
    for (;;)
        (void)sceKernelUsleep(1000000);
}

[[nodiscard]] constexpr std::span<const std::uint8_t, 7> glyph_rows(char character) noexcept
{
    for (const auto &glyph : glyphs)
    {
        if (glyph.character == character)
            return glyph.rows;
    }
    return glyphs.front().rows;
}

[[nodiscard]] constexpr std::size_t tiled_byte_offset(unsigned x, unsigned y) noexcept
{
    const std::uint32_t offset = ((y << 4) & 0x70U) ^ ((y << 5) & 0xf00U) ^ ((y << 9) & 0x1000U) ^
                                 ((y << 8) & 0x4000U) ^ ((x << 2) & 0xcU) ^ ((x << 5) & 0x380U) ^
                                 ((x << 4) & 0x400U) ^ ((x << 6) & 0x800U) ^ ((x << 9) & 0xa000U);
    const std::uint32_t blocks_per_row = (frame_width + 127U) >> 7;
    const std::uint32_t block_index = (y >> 7) * blocks_per_row + (x >> 7);

    return (static_cast<std::size_t>(block_index) << 16) + offset;
}

void put_pixel_unchecked(std::uint32_t *pixels, unsigned x, unsigned y, Color color) noexcept
{
    auto *bytes = reinterpret_cast<std::uint8_t *>(pixels);
    *reinterpret_cast<std::uint32_t *>(bytes + tiled_byte_offset(x, y)) =
        static_cast<std::uint32_t>(color);
}

void blend_pixel_unchecked(std::uint32_t *pixels, unsigned x, unsigned y,
                           Color color, std::uint8_t alpha) noexcept
{
    auto *pixel = reinterpret_cast<std::uint32_t *>(
        reinterpret_cast<std::uint8_t *>(pixels) + tiled_byte_offset(x, y));
    const std::uint32_t before = *pixel;
    const std::uint32_t after = static_cast<std::uint32_t>(color);
    const std::uint32_t inverse = 255u - alpha;
    std::uint32_t mixed = 0xff000000u;
    for (unsigned shift = 0; shift < 24; shift += 8)
    {
        const auto a = (after >> shift) & 255u;
        const auto b = (before >> shift) & 255u;
        mixed |= ((a * alpha + b * inverse + 127u) / 255u) << shift;
    }
    *pixel = mixed;
}

void fill_rect(std::uint32_t *pixels, unsigned x, unsigned y, unsigned width, unsigned height,
               Color color) noexcept
{
    if (x >= frame_width || y >= frame_height)
        return;

    const unsigned right = width > frame_width - x ? frame_width : x + width;
    const unsigned bottom = height > frame_height - y ? frame_height : y + height;
    for (unsigned row = y; row < bottom; ++row)
    {
        for (unsigned column = x; column < right; ++column)
            put_pixel_unchecked(pixels, column, row, color);
    }
}

void fill_circle(std::uint32_t *pixels, unsigned center_x, unsigned center_y, unsigned radius,
                 Color color) noexcept
{
    const int signed_radius = static_cast<int>(radius);
    for (int y = -signed_radius; y <= signed_radius; ++y)
    {
        for (int x = -signed_radius; x <= signed_radius; ++x)
        {
            if (x * x + y * y <= signed_radius * signed_radius)
            {
                const int pixel_x = static_cast<int>(center_x) + x;
                const int pixel_y = static_cast<int>(center_y) + y;
                if (pixel_x >= 0 && pixel_y >= 0)
                {
                    const auto bounded_x = static_cast<unsigned>(pixel_x);
                    const auto bounded_y = static_cast<unsigned>(pixel_y);
                    if (bounded_x < frame_width && bounded_y < frame_height)
                        put_pixel_unchecked(pixels, bounded_x, bounded_y, color);
                }
            }
        }
    }
}

void fill_triangle(std::uint32_t *pixels, unsigned center_x, unsigned top, unsigned half_width,
                   unsigned height, Color color) noexcept
{
    if (height == 0 || center_x >= frame_width)
        return;

    for (unsigned row = 0; row < height; ++row)
    {
        const unsigned half = row * half_width / height;
        const unsigned left = half > center_x ? 0 : center_x - half;
        const unsigned right = half >= frame_width - center_x ? frame_width : center_x + half + 1;
        fill_rect(pixels, left, top + row, right - left, 1, color);
    }
}

void draw_text(std::uint32_t *pixels, unsigned x, unsigned y, std::string_view value,
               unsigned scale, Color color) noexcept
{
    for (const char character : value)
    {
        const auto rows = glyph_rows(character);
        for (unsigned row = 0; row < rows.size(); ++row)
        {
            for (unsigned column = 0; column < 5; ++column)
            {
                if ((rows[row] & (1U << (4 - column))) != 0)
                    fill_rect(pixels, x + column * scale, y + row * scale, scale, scale, color);
            }
        }
        x += 6 * scale;
        if (x >= frame_width)
            return;
    }
}

void flush_range(void *address, std::size_t length) noexcept
{
    auto *at = static_cast<std::uint8_t *>(address);
    const auto *end = at + length;

    for (; at < end; at += 64)
        __asm__ volatile("clflush (%0)" : : "r"(at) : "memory");
    __asm__ volatile("mfence" ::: "memory");
}
} // namespace

bool has_surface() noexcept
{
    return surface_loaded;
}

void Canvas::clear(Color color) noexcept
{
    // Every swizzled pixel slot has the same value for a solid background.
    // A linear write avoids millions of tiled address calculations on WC RAM.
    const auto value = static_cast<std::uint32_t>(color);
    for (std::size_t index = 0; index < frame_bytes / sizeof(value); ++index)
        pixels_[index] = value;
}

void Canvas::rectangle(unsigned x, unsigned y, unsigned width, unsigned height,
                       Color color) noexcept
{
    fill_rect(pixels_, x, y, width, height, color);
}

void Canvas::circle(unsigned center_x, unsigned center_y, unsigned radius, Color color) noexcept
{
    fill_circle(pixels_, center_x, center_y, radius, color);
}

void Canvas::triangle(unsigned center_x, unsigned top, unsigned half_width, unsigned height,
                      Color color) noexcept
{
    fill_triangle(pixels_, center_x, top, half_width, height, color);
}

void Canvas::text(unsigned x, unsigned y, std::string_view value, unsigned scale,
                  Color color) noexcept
{
    draw_text(pixels_, x, y, value, scale, color);
}

void Canvas::smooth_text(unsigned x, unsigned y, std::string_view value,
                         Color color) noexcept
{
    if (!font_loaded)
    {
        text(x, y, value, 4, color);
        return;
    }
    for (const unsigned char character : value)
    {
        if (character >= 32 && character <= 126)
        {
            const auto *glyph = font_atlas.data() +
                static_cast<std::size_t>(character - 32) * font_width * font_height;
            for (unsigned row = 0; row < font_height && y + row < frame_height; ++row)
                for (unsigned column = 0; column < font_width && x + column < frame_width; ++column)
                {
                    const auto alpha = glyph[row * font_width + column];
                    if (alpha) blend_pixel_unchecked(pixels_, x + column, y + row, color, alpha);
                }
        }
        x += font_width;
        if (x >= frame_width) break;
    }
}

void read_asset_text(const char *path, std::span<char> destination,
                     std::string_view fallback) noexcept
{
    copy_message(destination, fallback);
    File descriptor{open(path, 0)};
    if (!descriptor.valid() || destination.empty())
        return;

    const long count = read(descriptor.get(), destination.data(), destination.size() - 1);
    if (count <= 0)
        return;

    std::size_t length = static_cast<std::size_t>(count);
    while (length > 0 && (destination[length - 1] == '\r' || destination[length - 1] == '\n'))
        --length;
    destination[length] = '\0';
}

[[noreturn]] void run(DrawScene draw, std::string_view ready_message,
                      OnButton on_button, SurfacePath surface_path,
                      OnUser on_user) noexcept
{
    trace_stage("entered");
    if (!verify_unique_ownership())
        halt("Freedom: unique ownership failed");
    trace_stage("ownership-ok");
    if (draw == nullptr)
        halt("Freedom: scene callback missing");

    trace_stage("splash-early", sceSystemServiceHideSplashScreen());
    const int video = sceVideoOutOpen(0xff, 0, 0, nullptr);
    trace_stage("video-open", video);
    if (video < 0)
        halt("Freedom: sceVideoOutOpen failed");

    const std::size_t pool_size = sceKernelGetDirectMemorySize();
    trace_stage("pool", static_cast<int>(pool_size >> 20));
    if (pool_size < memory_bytes)
        halt("Freedom: insufficient direct memory");

    std::int64_t physical_address = 0;
    int result =
        sceKernelAllocateDirectMemory(0, static_cast<std::int64_t>(pool_size), memory_bytes,
                                      memory_alignment, memory_type_wc_garlic, &physical_address);
    if (result < 0)
        halt("Freedom: direct-memory allocation failed");
    trace_stage("allocated", result);

    void *mapped = nullptr;
    result = sceKernelMapDirectMemory(&mapped, memory_bytes, map_protection, 0, physical_address,
                                      memory_alignment);
    if (result < 0)
        halt("Freedom: direct-memory mapping failed");
    trace_stage("mapped", result);

    Canvas first{static_cast<std::uint32_t *>(mapped)};
    auto *second_frame = static_cast<std::uint8_t *>(mapped) + frame_bytes;
    auto *surface_cache = second_frame + frame_bytes;
    auto *compressed_scratch = surface_cache + frame_bytes;
    char loaded_surface[96]{};
    if (surface_path != nullptr)
    {
        const char *path = surface_path();
        surface_loaded = load_surface_into(surface_cache, compressed_scratch, path);
        if (surface_loaded)
        {
            std::snprintf(loaded_surface, sizeof(loaded_surface), "%s", path);
            std::memcpy(mapped, surface_cache, frame_bytes);
        }
    }
    load_font_atlas();
    draw(first);
    trace_stage("first-drawn");
    flush_range(mapped, frame_bytes);
    trace_stage("flushed");

    std::array<VideoBuffer, 2> buffers{{
        {mapped, nullptr, nullptr, nullptr},
        {second_frame, nullptr, nullptr, nullptr},
    }};
    VideoAttribute attribute{};
    sceVideoOutSetBufferAttribute2(&attribute, pixel_format_rgba8_srgb, 0, frame_width,
                                   frame_height, 0, 0, 0);

    result = sceVideoOutRegisterBuffers2(video, 0, 0, buffers.data(),
                                         static_cast<std::int32_t>(buffers.size()), &attribute, 0,
                                         nullptr);
    if (result < 0)
        halt("Freedom: buffer registration failed");
    trace_stage("registered", result);
    trace_stage("flip-rate", sceVideoOutSetFlipRate(video, 0));
    if (sceVideoOutSubmitFlip(video, 0, 1, 1) < 0)
        halt("Freedom: initial flip failed");
    trace_stage("flipped");

    (void)sceVideoOutWaitVblank(video);
    trace_stage("vblank");
    trace_stage("splash-after-frame", sceSystemServiceHideSplashScreen());
    notify(ready_message);

    const int user_init = sceUserServiceInitialize(nullptr);
    trace_stage("user-init", user_init);
    std::int32_t user_id = -1;
    int user_result = sceUserServiceGetForegroundUser(&user_id);
    trace_stage("foreground-user", user_result);
    if (user_result != 0 || user_id < 0)
        user_result = sceUserServiceGetInitialUser(&user_id);
    trace_stage("user", user_result);
    if (user_result == 0)
    {
        trace_stage("local-user-id", user_id);
        if (on_user != nullptr)
        {
            on_user(user_id);
            std::memcpy(second_frame, surface_cache, frame_bytes);
            Canvas linked{reinterpret_cast<std::uint32_t *>(second_frame)};
            draw(linked);
            flush_range(second_frame, frame_bytes);
            if (sceVideoOutSubmitFlip(video, 1, 1, 1) < 0)
                halt("Freedom: linked-state flip failed");
        }
        const int pad_result = scePadInit();
        trace_stage("pad-init", pad_result);
        if (pad_result >= 0)
        {
            const int pad = scePadOpen(user_id, 0, 0, nullptr);
            trace_stage("pad-open", pad);
            if (pad >= 0)
            {
                std::uint32_t previous = 0;
                int shown = on_user != nullptr ? 1 : 0;
                alignas(16) std::array<std::uint8_t, 512> pad_data{};
                for (;;)
                {
                    if (scePadReadState(pad, pad_data.data()) >= 0)
                    {
                        std::uint32_t buttons = 0;
                        __builtin_memcpy(&buttons, pad_data.data(), sizeof(buttons));
                        const auto pressed = buttons & ~previous;
                        previous = buttons;
                        if (pressed && on_button != nullptr && on_button(pressed))
                        {
                            const int next = shown ^ 1;
                            Canvas frame{next ? reinterpret_cast<std::uint32_t *>(second_frame)
                                              : static_cast<std::uint32_t *>(mapped)};
                            if (surface_loaded)
                            {
                                const char *path = surface_path();
                                if (std::strcmp(loaded_surface, path) != 0)
                                {
                                    if (!load_surface_into(surface_cache, compressed_scratch,
                                                           path)) continue;
                                    std::snprintf(loaded_surface, sizeof(loaded_surface), "%s", path);
                                }
                                std::memcpy(next ? second_frame : mapped, surface_cache,
                                            frame_bytes);
                            }
                            draw(frame);
                            flush_range(next ? second_frame : mapped, frame_bytes);
                            if (sceVideoOutSubmitFlip(video, next, 1, 1) >= 0)
                                shown = next;
                            trace_stage("button", static_cast<int>(pressed));
                        }
                    }
                    (void)sceKernelUsleep(30000);
                }
            }
        }
    }
    // Returning from main or calling exit crashes this launch context.
    for (;;)
        (void)sceKernelUsleep(1000000);
}
} // namespace ps5::demo
