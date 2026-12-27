// Logical names survive source moves. The device probe is shared with the installed build.
export const audioFiles = Object.freeze({
  'audio-build.c': 'native/audio/v2/audio-build.c',
  'sound.c': 'native/audio/v2/sound.c',
  'sound.h': 'native/audio/v2/sound.h',
  'audio-probe.c': 'native/audio/audio-probe.c'
})

export const audioOptions = Object.freeze({
  abi: 1,
  library: Object.freeze(['-std=c11', '-dynamiclib', '-O3', '-Wall', '-Wextra', '-Werror',
    '-install_name', '@rpath/audio.dylib',
    '-framework', 'AudioToolbox', '-framework', 'AudioUnit', '-framework', 'CoreAudio']),
  probe: Object.freeze(['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-framework', 'CoreAudio'])
})

// Pin the four inputs above and the compact JSON of audioOptions as "audio.options".
// The digest itself is supplied to audio-build.c only after checking the staged bytes.
export const expectedAudioBuild = Object.freeze({
  abi: audioOptions.abi,
  inputs: '2df81b2aa7c4d10c39a989a7b17da60f4df38581932a90551b5bacaf4a7ddde7'
})
