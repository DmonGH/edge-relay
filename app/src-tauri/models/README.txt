The speech model for voice goes in this folder and is installed with the app.

The installer build downloads ggml-base.en-q5_1.bin (about 57 MB) from
https://huggingface.co/ggerganov/whisper.cpp into here. To build the app yourself with voice,
put that file here first. Any whisper.cpp model works; the app uses the first .bin file it finds.
A different model can also be named in ~/.edge-relay/config.json as "voiceModel".

Building on Windows yourself: set these two variables first, or speech will be about thirty times
slower (the build helper otherwise drops the optimisation flags for the C++ speech library):
  CMAKE_C_FLAGS_RELEASE=/MD /O2 /Ob2 /DNDEBUG
  CMAKE_CXX_FLAGS_RELEASE=/MD /O2 /Ob2 /DNDEBUG
