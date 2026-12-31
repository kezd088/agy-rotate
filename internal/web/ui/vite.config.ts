import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

const at = (path: string) => resolve(import.meta.dirname, path)

/** 后端的 CSP 是 style-src 'self'，运行时插的 <style> 会被拦。
    sonner 一引入就插一段，这里去掉，同一份样式由 src/index.css 引它的 dist/styles.css */
function sonnerWithoutStyleTag(): Plugin {
  const HEAD = "function __insertCSS(code) {"
  return {
    name: "sonner-without-style-tag",
    enforce: "pre",
    transform(code, id) {
      if (!/sonner\/dist\/index\.mjs/.test(id)) return
      if (!code.includes(HEAD)) this.error("sonner 换了插样式的写法，照新的改这里")
      return { code: code.replace(HEAD, `${HEAD} return;`), map: null }
    },
  }
}

export default defineConfig({
  base: "/static/",
  plugins: [sonnerWithoutStyleTag(), react(), tailwindcss()],
  resolve: {
    alias: [
      // CSP 没写 font-src，@font-face 也会被拦：主题里的这两行换成空的，字体由 src/fonts.ts 装
      {
        find: /^@fontsource-variable\/(geist|jetbrains-mono)$/,
        replacement: at("src/no-font.css"),
      },
      { find: "@", replacement: at("src") },
    ],
  },
  build: {
    outDir: at("../static"),
    emptyOutDir: true,
    // data: 地址不在 CSP 的 connect-src 里，字体要发成文件
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: {
        index: at("index.html"),
        login: at("login.html"),
        result: at("result.html"),
      },
      output: {
        // go:embed 不收下划线开头的文件，所以都带一个前缀
        entryFileNames: "assets/e-[name]-[hash].js",
        chunkFileNames: "assets/c-[name]-[hash].js",
        assetFileNames: "assets/a-[name]-[hash][extname]",
      },
    },
  },
})
