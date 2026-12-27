// Logical names survive source moves. The device probe is shared with the installed build.
export const audioFiles = Object.freeze({
  'audio-build.c': 'native/audio/v2/audio-build.c',
  'sound.c': 'native/audio/v2/sound.c',
  'sound.h': 'native/audio/v2/sound.h',
  'audio-probe.c': 'native/audio/audio-probe.c'
})

export const audioOptions = Object.freeze({
  abi: 2,
  capacity: 16384,
  library: Object.freeze(['-std=c11', '-dynamiclib', '-O3', '-Wall', '-Wextra', '-Werror',
    '-install_name', '@rpath/audio.dylib',
    '-framework', 'AudioToolbox', '-framework', 'AudioUnit', '-framework', 'CoreAudio']),
  probe: Object.freeze(['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-framework', 'CoreAudio'])
})

// Pin the four inputs above and the compact JSON of audioOptions as "audio.options".
// The digest itself is supplied to audio-build.c only after checking the staged bytes.
export const expectedAudioBuild = Object.freeze({
  abi: audioOptions.abi,
  inputs: '27b539a14291af1bd75f03edea803c31060b3cd7891befdc779aa737e18d1cd0'
})
