// Prints the mouth shapes for 16 kHz mono 16-bit PCM on stdin, one letter per 40 ms:
//   say -o v.wav --data-format=LEI16@16000 "father" && clang++ -std=c++17 firmware/tools/mouth.cpp -o mouth && tail -c +4097 v.wav | ./mouth
#include <cstdio>
#include "../src/mouth.h"

int main(int argc, char**) {
  int16_t s[MOUTH_WINDOW];
  while (fread(s, 2, MOUTH_WINDOW, stdin) == MOUTH_WINDOW) {
    const MouthShape m = mouthShape(s, MOUTH_WINDOW);
    if (argc > 1) printf("%c low=%.0f mid=%.0f high=%.0f open=%.2f\n", ".AEOUs"[(int)m.mouth], bandEnergy(s, MOUTH_WINDOW, 350, 300), bandEnergy(s, MOUTH_WINDOW, 850, 450), bandEnergy(s, MOUTH_WINDOW, 2400, 1000), m.open);
    else putchar(".AEOUs"[(int)m.mouth]);
  }
  putchar('\n');
}
