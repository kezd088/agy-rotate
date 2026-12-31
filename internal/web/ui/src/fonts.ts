import geist from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url"
import geistExt from "@fontsource-variable/geist/files/geist-latin-ext-wght-normal.woff2?url"
import mono from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2?url"

/* 后端的 CSP 没写 font-src，照 default-src 'none' 拦掉 @font-face 取字体；取文件走 connect-src 'self' 是放行的，
   所以自己取回来再装上。取不到就用系统字体 */
const LATIN =
  "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD"
const LATIN_EXT =
  "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF"

async function install(family: string, url: string, unicodeRange: string) {
  const got = await fetch(url)
  if (!got.ok) return
  const face = new FontFace(family, await got.arrayBuffer(), {
    weight: "100 900",
    unicodeRange,
  })
  document.fonts.add(await face.load())
}

for (const [family, url, range] of [
  ["Geist Variable", geist, LATIN],
  ["Geist Variable", geistExt, LATIN_EXT],
  ["JetBrains Mono Variable", mono, LATIN],
])
  install(family, url, range).catch(() => {})
