/* Freedom Network native title. Renderer derived from ps5-native-foundation,
 * Copyright (C) 2026 BlackBearReloaded, GPL-3.0-or-later. */
#include "demo_renderer.hpp"

#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string_view>

#include "native_auth.h"

namespace
{
enum class Page { login, register_account, keyboard };
enum class Field { online_id, password, invitation };

constexpr std::uint32_t up = 0x10, right = 0x20, down = 0x40, left = 0x80;
constexpr std::uint32_t r1 = 0x800, triangle = 0x1000, circle = 0x2000;
constexpr std::uint32_t cross = 0x4000, square = 0x8000;

Page page = Page::login;
Page return_page = Page::login;
Field active_field = Field::online_id;
int selected = 0;
int key_index = 0;
int key_page = 0;
char online_id[25]{};
char password[129]{};
char invitation[65]{};
char status[64]{};
std::uint32_t local_user_id = 0;
bool local_user_ready = false;

constexpr std::string_view lower = "abcdefghijklmnopqrstuvwxyz0123456789_-@.";
constexpr std::string_view upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-@.";
constexpr std::string_view symbols = " !#$%&'()*+,-./:;<=>?@[\\]^_`{|}~012345";
static_assert(lower.size() == 40 && upper.size() == 40);

const char *surface_path() noexcept
{
    return (page == Page::register_account ||
            (page == Page::keyboard && return_page == Page::register_account))
        ? "/app0/assets/register.tiled.deflate" : "/app0/assets/login.tiled.deflate";
}

void set_status(const char *message) noexcept
{
    std::snprintf(status, sizeof(status), "%s", message);
}

void clear_password() noexcept
{
    volatile char *cursor = password;
    for (std::size_t index = 0; index < sizeof(password); ++index) cursor[index] = 0;
}

void submit_account(bool registering) noexcept
{
    if (!local_user_ready) { set_status("LOCAL PS5 USER REQUIRED"); return; }
    char message[sizeof(status)]{};
    (void)freedom_native_auth_submit(local_user_id, registering ? 1 : 0,
                                     online_id, password,
                                     invitation, message, sizeof(message));
    clear_password();
    set_status(message);
}

void on_user(std::int32_t user_id) noexcept
{
    if (user_id < 0) return;
    local_user_id = static_cast<std::uint32_t>(user_id);
    local_user_ready = true;
    const int storage_error = freedom_native_storage_probe(local_user_id);
    if (storage_error != 0)
    {
        std::snprintf(status, sizeof(status), "STORAGE ERROR %d", storage_error);
        return;
    }
    if (freedom_native_saved_identity(local_user_id, online_id, sizeof(online_id)) == 0)
        set_status("LOCAL ACCOUNT LINKED");
    else
        set_status("STORAGE READY");
}

char *field_buffer() noexcept
{
    switch (active_field)
    {
    case Field::online_id: return online_id;
    case Field::password: return password;
    case Field::invitation: return invitation;
    }
    return online_id;
}

std::size_t field_capacity() noexcept
{
    switch (active_field)
    {
    case Field::online_id: return return_page == Page::register_account ? 17 : sizeof(online_id);
    case Field::password: return sizeof(password);
    case Field::invitation: return sizeof(invitation);
    }
    return sizeof(online_id);
}

bool allowed_id(char character) noexcept
{
    return (character >= 'a' && character <= 'z') ||
           (character >= 'A' && character <= 'Z') ||
           (character >= '0' && character <= '9') || character == '_' || character == '-';
}

bool append_character(char character) noexcept
{
    if (active_field == Field::online_id && !allowed_id(character))
    {
        set_status("ID: LETTERS NUMBERS _ -");
        return true;
    }
    char *value = field_buffer();
    const auto length = std::strlen(value);
    if (length + 1 >= field_capacity())
    {
        set_status("FIELD IS FULL");
        return true;
    }
    value[length] = character;
    value[length + 1] = '\0';
    status[0] = '\0';
    return true;
}

void begin_keyboard(Field field) noexcept
{
    active_field = field;
    return_page = page;
    key_index = 0;
    key_page = field == Field::online_id ? 1 : 0;
    page = Page::keyboard;
    status[0] = '\0';
}

std::string_view current_keys() noexcept
{
    return key_page == 0 ? lower : key_page == 1 ? upper : symbols;
}

bool on_button(std::uint32_t pressed) noexcept
{
    if (page == Page::keyboard)
    {
        if (pressed & left) { key_index = (key_index / 10) * 10 + (key_index + 9) % 10; return true; }
        if (pressed & right) { key_index = (key_index / 10) * 10 + (key_index + 1) % 10; return true; }
        if (pressed & up) { key_index = (key_index + 30) % 40; return true; }
        if (pressed & down) { key_index = (key_index + 10) % 40; return true; }
        if (pressed & r1) { key_page = (key_page + 1) % 3; return true; }
        if (pressed & square)
        {
            char *value = field_buffer();
            const auto length = std::strlen(value);
            if (length) value[length - 1] = '\0';
            return true;
        }
        if (pressed & cross)
        {
            const auto keys = current_keys();
            if (static_cast<std::size_t>(key_index) < keys.size())
                return append_character(keys[static_cast<std::size_t>(key_index)]);
            return false;
        }
        if (pressed & (triangle | circle)) { page = return_page; return true; }
        return false;
    }

    if (pressed & up) { selected = (selected + 4) % 5; return true; }
    if (pressed & down) { selected = (selected + 1) % 5; return true; }
    if (pressed & circle && page == Page::register_account)
    { page = Page::login; selected = 0; return true; }
    if (!(pressed & cross)) return false;

    if (page == Page::login)
    {
        if (selected == 0) { begin_keyboard(Field::online_id); return true; }
        if (selected == 1) { begin_keyboard(Field::password); return true; }
        if (selected == 2) { submit_account(false); return true; }
        if (selected == 3) { set_status("PHONE LINK IS BEING CONNECTED"); return true; }
        page = Page::register_account; selected = 0; status[0] = '\0'; return true;
    }
    if (selected == 0) { begin_keyboard(Field::online_id); return true; }
    if (selected == 1) { begin_keyboard(Field::password); return true; }
    if (selected == 2) { begin_keyboard(Field::invitation); return true; }
    if (selected == 3) { submit_account(true); return true; }
    page = Page::login; selected = 0; status[0] = '\0'; return true;
}

struct Rect { unsigned x, y, width, height; };
constexpr Rect login_rects[5]{{1072, 337, 711, 92}, {1072, 485, 711, 75},
                              {1072, 645, 711, 77}, {1072, 742, 711, 77},
                              {1260, 849, 500, 65}};
constexpr Rect register_rects[5]{{1072, 308, 711, 92}, {1072, 461, 711, 77},
                                 {1072, 602, 711, 77}, {1072, 765, 711, 77},
                                 {1072, 855, 711, 70}};

void outline(ps5::demo::Canvas &canvas, Rect rect, ps5::demo::Color color) noexcept
{
    canvas.rectangle(rect.x, rect.y, rect.width, 5, color);
    canvas.rectangle(rect.x, rect.y + rect.height - 5, rect.width, 5, color);
    canvas.rectangle(rect.x, rect.y, 5, rect.height, color);
    canvas.rectangle(rect.x + rect.width - 5, rect.y, 5, rect.height, color);
}

void masked(char *out, std::size_t capacity, const char *value) noexcept
{
    const auto length = std::strlen(value);
    const auto shown = length < capacity - 1 ? length : capacity - 1;
    for (std::size_t index = 0; index < shown; ++index) out[index] = '*';
    out[shown] = '\0';
}

void draw_keyboard(ps5::demo::Canvas &canvas) noexcept
{
    using ps5::demo::Color;
    canvas.rectangle(845, 165, 990, 770, Color::background);
    canvas.rectangle(845, 165, 990, 6, Color::cyan);
    const char *label = active_field == Field::online_id ? "FREEDOM ONLINE ID" :
                        active_field == Field::password ? "PASSWORD" : "INVITATION CODE";
    canvas.smooth_text(910, 200, label, Color::white);
    canvas.rectangle(910, 270, 860, 74, Color::panel);
    char hidden[33]{};
    if (active_field == Field::password)
    {
        masked(hidden, sizeof(hidden), password);
        canvas.smooth_text(930, 283, hidden, Color::white);
    }
    else
        canvas.smooth_text(930, 283, field_buffer(), Color::white);
    const auto keys = current_keys();
    for (int index = 0; index < 40; ++index)
    {
        const unsigned x = 910u + static_cast<unsigned>(index % 10) * 86u;
        const unsigned y = 380u + static_cast<unsigned>(index / 10) * 82u;
        canvas.rectangle(x, y, 74, 68, index == key_index ? Color::cyan : Color::panel);
        const char key[2]{static_cast<std::size_t>(index) < keys.size() ?
                              keys[static_cast<std::size_t>(index)] : ' ', '\0'};
        canvas.smooth_text(x + 25, y + 14, key,
                           index == key_index ? Color::background : Color::white);
    }
    canvas.smooth_text(910, 745, "R1: CHANGE KEYS", Color::white);
    canvas.smooth_text(910, 792, "X: ADD   SQUARE: DELETE", Color::white);
    canvas.smooth_text(910, 839, "TRIANGLE: DONE   O: BACK", Color::white);
    if (status[0]) canvas.smooth_text(910, 886, status, Color::cyan);
}

void draw_scene(ps5::demo::Canvas &canvas) noexcept
{
    using ps5::demo::Color;
    if (!ps5::demo::has_surface())
    {
        canvas.clear(Color::background);
        canvas.smooth_text(160, 150, "FREEDOM SIGN IN", Color::white);
        canvas.smooth_text(160, 240, "ARTWORK COULD NOT LOAD", Color::cyan);
        return;
    }
    if (page == Page::keyboard) { draw_keyboard(canvas); return; }
    const bool registering = page == Page::register_account;
    outline(canvas, registering ? register_rects[selected] : login_rects[selected], Color::cyan);
    canvas.smooth_text(1094, registering ? 330 : 353, online_id, Color::white);
    char hidden[25]{};
    masked(hidden, sizeof(hidden), password);
    canvas.smooth_text(1094, registering ? 483 : 496, hidden, Color::white);
    if (registering)
        canvas.smooth_text(1094, 620, invitation, Color::white);
    if (status[0])
    {
        canvas.rectangle(1060, 954, 750, 64, Color::background);
        canvas.smooth_text(1080, 965, status, Color::cyan);
    }
}
} // namespace

int main()
{
    ps5::demo::run(draw_scene, "Freedom Network title opened", on_button,
                   surface_path, on_user);
}
