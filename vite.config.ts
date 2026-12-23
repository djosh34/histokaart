import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'

/** Gives the service worker the list of files to store and a version that changes with any of them. */
function serviceWorkerFiles(): Plugin {
  return {
    name: 'service-worker-files',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const worker = bundle['sw.js']
        if (worker?.type !== 'chunk') this.error('sw.js is missing from the build')
        const hash = createHash('sha256').update(worker.code)
        const files = ['./']
        for (const [name, file] of Object.entries(bundle)) {
          if (file === worker) continue
          hash.update(file.type === 'chunk' ? file.code : file.source)
          if (name !== 'index.html') files.push(name)
        }
        for (const name of readdirSync('public')) {
          hash.update(readFileSync(`public/${name}`))
          files.push(name)
        }
        worker.code = worker.code
          .replaceAll('__FILES__', JSON.stringify(files))
          .replaceAll('__VERSION__', JSON.stringify(hash.digest('hex').slice(0, 12)))
      },
    },
  }
}

export default defineConfig({
  base: './',
  plugins: [serviceWorkerFiles()],
  build: {
    target: 'safari17',
    modulePreload: false,
    rolldownOptions: {
      input: { index: 'index.html', sw: 'src/sw/sw.ts' },
      output: { entryFileNames: chunk => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js') },
    },
  },
})
