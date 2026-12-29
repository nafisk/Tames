// The keys are persisted in user settings. Keep gallery order for shortcuts 1 to 9.
function gallery(name, base, active, detail, white, muted, shade, deep, error) {
  return Object.freeze({name, base, active, detail, white, muted, shade, deep, error})
}

export const defaultTheme = 'riptide'
export const defaultMenuSize = 'standard'
export const menuSizes = Object.freeze(['auto', 'compact', 'standard', 'large'])

export const themes = Object.freeze({
  'moonrise': gallery('Moonrise', '#110E2C', '#C598FF', '#64EDE2', '#F7F4FF', '#B3B0D7', '#8950E0', '#472376', '#FF93AA'),
  'riptide': gallery('Riptide', '#001C34', '#47DFFF', '#61FFB6', '#EDFCFF', '#99C3DF', '#148FD9', '#164580', '#FF959D'),
  'cherry-rush': gallery('Cherry Rush', '#160F1B', '#FF5675', '#81CCFF', '#FFF5F8', '#C7ADBF', '#B81B4E', '#631C42', '#FFADBC'),
  'pocket': gallery('Pocket', '#C9E29B', '#193F32', '#36552D', '#152F25', '#38562D', '#558441', '#91B757', '#642234'),
  'sakura': gallery('Sakura', '#FFF1F6', '#AC175F', '#5B4495', '#321C42', '#6B5072', '#DA5D94', '#F6B9D2', '#A51430'),
  'blueprint': gallery('Blueprint', '#1438B5', '#F4FBFF', '#85F7FF', '#F0F6FF', '#C0D6FF', '#73BFFF', '#2454D9', '#FFE2EE'),
  'mint-circuit': gallery('Mint Circuit', '#0C1020', '#50FBD0', '#BBA3FF', '#F3F6FF', '#A1AEC8', '#1AAB9C', '#174958', '#FF8A9B'),
  'bubblegum': gallery('Bubblegum', '#180E24', '#FF78C5', '#65E6FF', '#FFF4FE', '#BEA9CA', '#C12D83', '#661D52', '#FF9D91'),
  'laser-lime': gallery('Laser Lime', '#0B151B', '#B3FA54', '#99ADFF', '#F3FAFE', '#A0B5BE', '#6BA629', '#344F26', '#FF909A')
})

function buildPalette({base, active, detail, white, muted, shade, deep, error}) {
  return Object.freeze({
    base, title:white, brandT:active, brandRest:white, tagMain:white, tagGold:active,
    selected:active, text:white, quiet:muted, muted, rule:deep, hint:muted, keycap:white,
    detail, error, barFill:active, barEmpty:shade, pillInk:base, pillBg:active, pillSub:base,
    inputBg:base, inputText:white, inputCursor:detail, inputMuted:muted, shade, deep
  })
}

const palettes = new Map(Object.entries(themes).map(([id, colors]) => [id, buildPalette(colors)]))
export const defaultPalette = palettes.get(defaultTheme)
export const themePalette = id => palettes.get(id) ?? defaultPalette
