// The robot on the home screen. It shows with its body what the pocket is doing, so nothing has to be read.
#pragma once
#include <M5Unified.h>
#include "mouth.h"

enum class Mood : uint8_t { Asleep, Idle, Listening, Thinking, Working, Speaking, Happy, Sad };
enum class Activity : uint8_t { Thinking, Reading, Writing, Running, Web };

struct AvatarInput {
  Mood mood = Mood::Asleep;
  Activity activity = Activity::Thinking;
  MouthShape mouth = {Mouth::Closed, 0};
  float mic = 0;     // 0 to 1
  int running = 0;   // Tasks at work, shown as sheets of paper.
  int hue = 210;     // The project's colour.
  bool lowBattery = false;
};

class Avatar {
 public:
  void redraw() { faces_ = 255; }  // The next frame is a full one.

  // Most frames change only the face, and redrawing just that is three times as fast. Returns true when it was
  // enough; the caller then sends only the area in x, y, w, h.
  bool draw(M5Canvas& c, const AvatarInput& in, int& x, int& y, int& w0, int& h0) {
    const uint32_t now = millis();
    // Easing depends on elapsed time, so a slow frame does not slow the movement.
    const float dt = fminf(0.2f, (now - last_) / 1000.0f);
    last_ = now;
    const float t = now / 1000.0f;
    auto ease = [&](float& v, float to, float speed) { v += (to - v) * (1 - expf(-speed * dt)); };

    const bool work = in.mood == Mood::Working;
    ease(desk_, work ? 1 : 0, 5);
    ease(hue_, hue_ + remainderf(in.hue - hue_, 360), 6);
    ease(mic_, in.mic, 14);

    // Eyes: height, and where they look.
    float eyeH = 1, lookX = 0, lookY = 0;
    if (now > nextGlance_) { glance_ = (int)random(-10, 11); nextGlance_ = now + random(900, 3600); }
    if (now > nextBlink_) { blinkAt_ = now; nextBlink_ = now + random(1800, 5200); }
    switch (in.mood) {
      case Mood::Asleep: eyeH = 0.07f; break;
      case Mood::Idle: lookX = glance_; break;
      case Mood::Listening: eyeH = 1.14f + mic_ * 0.12f; lookY = -2; break;
      case Mood::Thinking: lookX = 9 * sinf(t * 1.7f); lookY = -11; eyeH = 0.9f; break;
      case Mood::Working: lookX = in.activity == Activity::Reading ? 10 * sinf(t * 3.2f) : 4 * sinf(t * 1.3f); lookY = 9; eyeH = 0.72f; break;
      case Mood::Speaking: lookX = glance_ * 0.3f; break;
      case Mood::Happy: break;
      case Mood::Sad: eyeH = 0.6f; lookY = 7; break;
    }
    if (in.mood != Mood::Asleep && now - blinkAt_ < 130) eyeH = 0.07f;
    ease(eyeH_, eyeH, eyeH < 0.1f ? 60 : 22);
    ease(lookX_, lookX, 12);
    ease(lookY_, lookY, 12);

    // Mouth: width, height, and curve of the lips.
    float w = 40, h = 5, curve = 5;
    if (in.mood == Mood::Speaking) {
      const float o = in.mouth.open;
      switch (in.mouth.mouth) {
        case Mouth::Closed: w = 38; h = 5; curve = 3; break;
        case Mouth::Ah: w = 48; h = 16 + 22 * o; curve = 0; break;
        case Mouth::Ee: w = 66; h = 9 + 8 * o; curve = 0; break;
        case Mouth::Oh: w = 32; h = 16 + 16 * o; curve = 0; break;
        case Mouth::Oo: w = 20; h = 12 + 8 * o; curve = 0; break;
        case Mouth::Teeth: w = 46; h = 8; curve = 0; break;
      }
    } else if (in.mood == Mood::Happy) { w = 58; curve = 14; }
    else if (in.mood == Mood::Sad) { w = 36; curve = -9; }
    else if (in.mood == Mood::Listening) { w = 18; h = 9; curve = 0; }
    else if (in.mood == Mood::Thinking) { w = 20; curve = 0; }
    else if (in.mood == Mood::Working) { w = 24; curve = 2; }
    else if (in.mood == Mood::Asleep) { w = 14; h = 8 + 4 * sinf(t * 1.6f); curve = 0; }
    ease(mouthW_, w, 26);
    ease(mouthH_, h, 30);
    ease(curve_, curve, 14);

    // The whole figure: large when it is with you, small behind the desk when it works.
    const float breathe = sinf(t * (in.mood == Mood::Asleep ? 1.6f : 2.2f)) * 2.5f;
    const float nod = in.mood == Mood::Speaking ? in.mouth.open * 3 : work ? sinf(t * 9) * 1.2f : 0;
    const float s = 1 - 0.46f * desk_;
    const bool onlyFace = in.mood == drawn_ && (in.mood == Mood::Speaking || in.mood == Mood::Idle) && desk_ < 0.01f && fabsf(remainderf(in.hue - hue_, 360)) < 0.5f && ++faces_ % 4;
    if (onlyFace) {
      x = cx_ - 86; y = cy_ - 60; w0 = 172; h0 = 114;
      c.fillSmoothRoundRect(x, y, w0, h0, 30, rgb(c, 0x0D141C));
      face(c, in, cx_, cy_, 1, 0xDFF6FF);
      return true;
    }
    drawn_ = in.mood;
    const int cx = 160 + (int)(in.mood == Mood::Thinking ? 4 * sinf(t * 1.7f) : 0), cy = (int)(124 - 24 * desk_ + breathe * s + nod);

    cx_ = cx; cy_ = cy;

    const uint32_t body = hsl(hue_, 0.62f, 0.60f), shade = hsl(hue_, 0.55f, 0.42f), wall = hsl(hue_, 0.38f, 0.10f), glow = 0xDFF6FF;
    c.fillScreen(rgb(c, wall));
    c.fillSmoothCircle(cx, cy, (int)(150 * s), rgb(c, hsl(hue_, 0.40f, 0.14f)));
    if (desk_ > 0.03f) room(c, t);

    // Shoulders, antenna, ears, head.
    const int bodyTop = cy + (int)(74 * s);
    c.fillSmoothRoundRect(cx - (int)(74 * s), bodyTop, (int)(148 * s), 150, (int)(34 * s), rgb(c, shade));
    const uint32_t light = in.mood == Mood::Sad ? 0xFF5A5A : in.mood == Mood::Listening ? 0xFF4D6D : work ? 0xFFC247 : in.mood == Mood::Asleep ? 0x56616E : in.mood == Mood::Happy ? 0x5BE49B : 0x7FD8FF;
    const float pulse = work || in.mood == Mood::Thinking ? 1 + 0.25f * sinf(t * 7) : 1 + 0.5f * mic_;
    c.fillRect(cx - (int)(3 * s), cy - (int)(98 * s), max(2, (int)(7 * s)), (int)(24 * s), rgb(c, shade));
    c.fillSmoothCircle(cx, cy - (int)(100 * s), max(3, (int)(9 * s * pulse)), rgb(c, light));
    const int ear = in.mood == Mood::Listening ? (int)(4 + 12 * mic_) : 0;
    for (int side = -1; side <= 1; side += 2) {
      c.fillSmoothRoundRect(cx + side * (int)((108 + ear) * s) - (int)(14 * s), cy - (int)((26 + ear) * s), (int)(28 * s), (int)((52 + 2 * ear) * s), (int)(12 * s), rgb(c, in.mood == Mood::Listening ? light : shade));
    }
    c.fillSmoothRoundRect(cx - (int)(106 * s), cy - (int)(78 * s), (int)(212 * s), (int)(158 * s), (int)(44 * s), rgb(c, shade));
    c.fillSmoothRoundRect(cx - (int)(106 * s), cy - (int)(80 * s), (int)(212 * s), (int)(151 * s), (int)(44 * s), rgb(c, body));
    c.fillSmoothRoundRect(cx - (int)(86 * s), cy - (int)(60 * s), (int)(172 * s), (int)(114 * s), (int)(30 * s), rgb(c, 0x0D141C));
    face(c, in, cx, cy, s, glow);

    if (desk_ > 0.03f) deskFront(c, in, cx, t, body);
    if (in.mood == Mood::Thinking) for (int i = 0; i < 3; i++) c.fillSmoothCircle(248 + i * 20, 34 - (int)(6 * fmaxf(0, sinf(t * 6 - i))), 6, rgb(c, glow));
    if (in.mood == Mood::Asleep) sleep(c, t);
    if (in.mood == Mood::Happy) for (int i = 0; i < 5; i++) {
      const float a = i * 1.2566f + t * 0.8f, r = 122 + 7 * sinf(t * 5 + i);
      star(c, cx + (int)(r * cosf(a) * 1.08f), cy + (int)(r * sinf(a) * 0.8f), 7, 0xFFE27A);
    }
    if (in.lowBattery) { c.drawRoundRect(286, 8, 24, 13, 3, rgb(c, 0xFF5A5A)); c.fillRect(310, 12, 2, 5, rgb(c, 0xFF5A5A)); c.fillRect(289, 11, 4, 7, rgb(c, 0xFF5A5A)); }
    return false;
  }

 private:
  uint32_t last_ = 0, nextBlink_ = 0, blinkAt_ = 0, nextGlance_ = 0;
  float desk_ = 0, hue_ = 210, mic_ = 0, eyeH_ = 0.07f, lookX_ = 0, lookY_ = 0, mouthW_ = 20, mouthH_ = 5, curve_ = 0;
  int glance_ = 0, cx_ = 160, cy_ = 124;
  uint8_t faces_ = 0;
  Mood drawn_ = Mood::Asleep;

  static uint16_t rgb(M5Canvas& c, uint32_t v) { return c.color565(v >> 16, v >> 8 & 255, v & 255); }

  static uint32_t hsl(float h, float s, float l) {
    h = fmodf(h + 720, 360);
    const float k = (1 - fabsf(2 * l - 1)) * s, x = k * (1 - fabsf(fmodf(h / 60, 2) - 1)), m = l - k / 2;
    float r = 0, g = 0, b = 0;
    if (h < 60) { r = k; g = x; } else if (h < 120) { r = x; g = k; } else if (h < 180) { g = k; b = x; }
    else if (h < 240) { g = x; b = k; } else if (h < 300) { r = x; b = k; } else { r = k; b = x; }
    return (uint32_t)((r + m) * 255) << 16 | (uint32_t)((g + m) * 255) << 8 | (uint32_t)((b + m) * 255);
  }

  // A smile or a frown: a thick parabola. Positive curves up at the ends.
  static void lips(M5Canvas& c, int x, int y, float w, float curve, float r, uint16_t color) {
    float px = -w / 2, py = -curve;
    for (int i = 1; i <= 8; i++) {
      const float u = i / 4.0f - 1, nx = u * w / 2, ny = -curve * u * u;
      c.drawWideLine(x + (int)px, y + (int)py, x + (int)nx, y + (int)ny, r, color);
      px = nx; py = ny;
    }
  }

  void face(M5Canvas& c, const AvatarInput& in, int cx, int cy, float s, uint32_t glow) {
    const uint16_t ink = rgb(c, glow);
    const int ey = cy - (int)((18 - lookY_) * s);
    for (int side = -1; side <= 1; side += 2) {
      const int ex = cx + (int)((side * 38 + lookX_) * s);
      if (in.mood == Mood::Happy) { lips(c, ex, ey - (int)(10 * s), 34 * s, -16 * s, 3.5f * s, ink); continue; }
      const int w = (int)(26 * s), h = max(4, (int)(40 * eyeH_ * s));
      c.fillSmoothRoundRect(ex - w / 2, ey - h / 2, w, h, min(w, h) / 2 - 1, ink);
      if (h > 20) c.fillSmoothCircle(ex + (int)(4 * s), ey - h / 4, max(1, (int)(4 * s)), rgb(c, 0xFFFFFF));
      // Brows only when something went wrong.
      if (in.mood == Mood::Sad) c.drawWideLine(ex - side * (int)(16 * s), ey - (int)(30 * s), ex + side * (int)(14 * s), ey - (int)(20 * s), 3 * s, ink);
    }
    const int my = cy + (int)(29 * s);
    if (mouthH_ < 7.5f) { lips(c, cx, my + (int)(curve_ * 0.5f * s), mouthW_ * s, curve_ * s, fmaxf(1.2f, 2.8f * s), ink); return; }
    const int w = (int)(mouthW_ * s), h = (int)(mouthH_ * s), r = min(w, h) / 2;
    c.fillSmoothRoundRect(cx - w / 2, my - h / 2, w, h, r, ink);
    if (h > 9 && w > 9) {
      c.fillSmoothRoundRect(cx - w / 2 + 3, my - h / 2 + 3, w - 6, h - 6, max(1, r - 3), rgb(c, 0x5A1830));
      if (h > 18) c.fillSmoothRoundRect(cx - w / 4, my + h / 2 - 3 - h / 4, w / 2, h / 4, h / 8, rgb(c, 0xFF7C8E));
    }
  }

  // Behind the robot while it works: a window at night and a lamp.
  void room(M5Canvas& c, float t) {
    const int x = 18 - (int)(130 * (1 - desk_));
    c.fillRoundRect(x, 26, 76, 66, 6, rgb(c, hsl(hue_, 0.30f, 0.24f)));
    c.fillRect(x + 5, 31, 66, 56, rgb(c, 0x0A1024));
    c.fillSmoothCircle(x + 54, 46, 8, rgb(c, 0xF4EBC1));
    for (int i = 0; i < 6; i++) if (sinf(t * 1.3f + i * 2) > -0.6f) c.fillRect(x + 10 + (i * 23) % 56, 38 + (i * 17) % 44, 2, 2, rgb(c, 0xC9D6FF));
    c.fillRect(x + 36, 31, 3, 56, rgb(c, hsl(hue_, 0.30f, 0.24f)));
  }

  void deskFront(M5Canvas& c, const AvatarInput& in, int cx, float t, uint32_t body) {
    const int y = 184 + (int)(70 * (1 - desk_));
    c.fillRect(0, y, 320, 240 - y > 0 ? 240 - y : 0, rgb(c, 0x6B4630));
    c.fillRect(0, y, 320, 5, rgb(c, 0x8D6144));
    // Laptop, seen from behind, with a light that flickers as it works.
    c.fillSmoothRoundRect(cx - 48, y - 44, 96, 58, 6, rgb(c, 0xB9C4CF));
    c.fillRect(cx - 58, y + 12, 116, 6, rgb(c, 0x8E9AA6));
    c.fillSmoothCircle(cx, y - 16, 7, rgb(c, sinf(t * 5) > -0.3f ? 0xFFFFFF : 0xE3ECF3));
    // Hands: quick for writing, still for reading.
    const float speed = in.activity == Activity::Writing || in.activity == Activity::Running ? 19 : in.activity == Activity::Reading ? 0 : 7;
    for (int side = -1; side <= 1; side += 2) c.fillSmoothCircle(cx + side * 60, y + 1 - (int)(5 * fabsf(sinf(t * speed + side))), 11, rgb(c, body));
    // One sheet of paper per running task.
    for (int i = 0; i < min(in.running, 6); i++) { c.fillRect(24 + (i % 2) * 4, y - 6 - i * 6, 44, 5, rgb(c, i % 2 ? 0xDCE3EA : 0xF7FAFC)); }
    // Coffee.
    c.fillSmoothRoundRect(258, y - 22, 26, 26, 5, rgb(c, 0xE9EEF3));
    c.drawArc(286, y - 10, 9, 6, 270, 90, rgb(c, 0xE9EEF3));
    for (int i = 0; i < 2; i++) for (int k = 0; k < 5; k++) c.fillSmoothCircle(266 + i * 10 + (int)(3 * sinf(t * 3 + k * 0.9f + i)), y - 28 - k * 4, 1, rgb(c, 0x8FA0B0));
    bubble(c, in.activity, 252 + (int)(100 * (1 - desk_)), 52 + (int)(3 * sinf(t * 2)), t);
  }

  // What the current step is, as a picture.
  void bubble(M5Canvas& c, Activity a, int x, int y, float t) {
    const uint16_t paper = rgb(c, 0xF2F6FA), ink = rgb(c, 0x25313D), accent = rgb(c, hsl(hue_, 0.7f, 0.45f));
    c.fillSmoothCircle(x - 30, y + 36, 4, paper);
    c.fillSmoothCircle(x - 20, y + 28, 7, paper);
    c.fillSmoothRoundRect(x - 34, y - 27, 68, 52, 18, paper);
    switch (a) {
      case Activity::Reading:
        for (int side = -1; side <= 1; side += 2) {
          c.fillRoundRect(side < 0 ? x - 21 : x + 1, y - 15, 20, 28, 2, accent);
          for (int i = 0; i < 4; i++) c.fillRect(side < 0 ? x - 18 : x + 4, y - 10 + i * 6, 14, 2, paper);
        }
        break;
      case Activity::Writing: {
        const int k = (int)(fmodf(t * 1.4f, 1) * 26);
        c.fillRect(x - 16, y + 11, k, 3, accent);
        c.drawWideLine(x - 14 + k, y + 7, x - 1 + k, y - 12, 3, ink);
        break;
      }
      case Activity::Running:
        c.fillRoundRect(x - 23, y - 17, 46, 32, 5, ink);
        c.drawWideLine(x - 16, y - 8, x - 9, y - 1, 1.5f, paper);
        c.drawWideLine(x - 9, y - 1, x - 16, y + 6, 1.5f, paper);
        if (fmodf(t, 0.8f) < 0.45f) c.fillRect(x - 3, y + 4, 12, 3, rgb(c, 0x5BE49B));
        break;
      case Activity::Web: {
        const int r = 17, w = (int)(r * fabsf(cosf(t * 1.6f)));
        c.fillSmoothCircle(x, y - 1, r, accent);
        c.drawEllipse(x, y - 1, w, r, paper);
        c.drawFastHLine(x - r, y - 1, 2 * r, paper);
        c.drawFastVLine(x, y - 1 - r, 2 * r, paper);
        break;
      }
      case Activity::Thinking:
        for (int i = 0; i < 3; i++) c.fillSmoothCircle(x - 15 + i * 15, y - 1 - (int)(5 * fmaxf(0, sinf(t * 6 - i))), 5, ink);
        break;
    }
  }

  static void sleep(M5Canvas& c, float t) {
    for (int i = 0; i < 3; i++) {
      const float u = fmodf(t * 0.35f + i / 3.0f, 1);
      const int size = 5 + (int)(9 * u), x = 246 + (int)(44 * u) + (int)(4 * sinf(u * 9)), y = 70 - (int)(56 * u);
      const uint16_t color = c.color565(120 + 80 * (1 - u), 140 + 80 * (1 - u), 170 + 80 * (1 - u));
      c.drawWideLine(x, y, x + size, y, 1.2f, color);
      c.drawWideLine(x + size, y, x, y + size, 1.2f, color);
      c.drawWideLine(x, y + size, x + size, y + size, 1.2f, color);
    }
  }

  static void star(M5Canvas& c, int x, int y, int r, uint32_t color) {
    const uint16_t k = rgb(c, color);
    c.fillTriangle(x - r, y, x + r, y, x, y - r / 3, k); c.fillTriangle(x - r, y, x + r, y, x, y + r / 3, k);
    c.fillTriangle(x, y - r, x, y + r, x - r / 3, y, k); c.fillTriangle(x, y - r, x, y + r, x + r / 3, y, k);
  }
};
