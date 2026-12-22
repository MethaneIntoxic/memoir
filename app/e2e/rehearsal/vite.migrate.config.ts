import { defineConfig, mergeConfig, type Plugin } from 'vite'
import base from '../../vite.config.ts'

// Release B for the rehearsal only: today's source with the one line `MIGRATE = false` read as `true` while it is built.
// No product file changes, and only `npm run rehearse` uses this config. A line that is not there fails the build.
const OFF = 'export const MIGRATE = false'

function migrateOn(): Plugin {
  let replaced = false
  return {
    name: 'memoir-rehearsal-migrate-on',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/src/memoir/library-facade.ts')) return null
      if (!code.includes(OFF)) this.error(`rehearsal: "${OFF}" is not in library-facade.ts`)
      replaced = true
      return { code: code.replace(OFF, 'export const MIGRATE = true'), map: null }
    },
    buildEnd() {
      if (!replaced) this.error('rehearsal: library-facade.ts was not part of the build, so the switch was not turned on')
    },
  }
}

export default mergeConfig(base, defineConfig({ plugins: [migrateOn()] }))
