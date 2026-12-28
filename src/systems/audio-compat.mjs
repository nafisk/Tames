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
  inputs: linux ? '294a380b067ddd54132ad2e0c7b6c8fcd3eaf0eecbe49cb909ddde6ab14d8203' : '9fbad2912f515dc73dc1c54047c96f5fd7f16aa2a4f937d2dcdabf5657c6deda'
})
