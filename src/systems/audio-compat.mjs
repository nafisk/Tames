const linux = process.platform === 'linux'
export const audioFiles = Object.freeze({
  'audio-build.c': 'native/audio/v2/audio-build.c',
  'sound.c': 'native/audio/v2/sound.c',
  'sound.h': 'native/audio/v2/sound.h',
  'audio-probe.c': linux ? 'native/linux/audio-probe.c' : 'native/audio/audio-probe.c'
})

export const audioOptions = Object.freeze({
  abi: 3,
  capacity: 16384,
  library: Object.freeze(linux
    ? ['-std=c11', '-D_POSIX_C_SOURCE=200809L', '-shared', '-fPIC', '-Wl,-z,defs', '-O3', '-Wall', '-Wextra', '-Werror']
    : ['-x', 'objective-c', '-std=c11', '-dynamiclib', '-O3', '-Wall', '-Wextra', '-Werror',
    '-framework', 'Foundation',
    '-install_name', '@rpath/audio.dylib',
    '-framework', 'AudioToolbox', '-framework', 'AudioUnit', '-framework', 'CoreAudio']),
  ...(linux && {libs: Object.freeze(['-lSDL2', '-lm'])}),
  probe: Object.freeze(linux ? ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'] : ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-framework', 'CoreAudio'])
})

// Pin the four inputs above and the compact JSON of audioOptions as "audio.options".
// The digest itself is supplied to audio-build.c only after checking the staged bytes.
export const expectedAudioBuild = Object.freeze({
  abi: audioOptions.abi,
  inputs: linux ? 'c9062e46ced737eb926cc056b5c82ad195a0f287f8b495db29451af7b836f615' : 'a50b4731f56739d06f45bb3297cca444d2ba3604590a16db907d8f3b033ed5c9'
})
