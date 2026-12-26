import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'kaka-life-'))
process.env.DSH_HOME = home
after(() => rmSync(home, { recursive: true, force: true }))
const { apply } = await import('../lib/index.js')
const runtime = await import('../lib/runtime.js')
runtime.ensureDirs()
runtime.patchSettings({ life: { enabled: false } })

for (const keys of [['std:timer'], ['timer'], ['std:timer', 'timer']]) {
  test(`one life thread, cleanup and reactivation: ${keys.join(' + ')}`, async () => {
    const routes = new Map()
    const handles = new Set()
    const services = new Map(keys.map(key => [key, {
      interval(fn, ms) {
        assert.equal(key, keys[0])
        assert.equal(ms, 5000)
        handles.add(fn)
        return () => handles.delete(fn)
      },
    }]))
    let activate
    const ctx = {
      get: key => services.get(key),
      on: () => () => {},
      effect: fn => fn(),
      inject([key], mount) {
        if (key === 'webServer') {
          mount({ webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } } })
          return
        }
        assert.equal(key, keys[0])
        assert.equal(activate, undefined)
        activate = () => {
          const cleanup = []
          const dispose = mount({ get: name => ({ interval: (fn, ms) => cleanup.push(services.get(name).interval(fn, ms)) }) })
          return () => { dispose(); cleanup.forEach(fn => fn()) }
        }
      },
    }
    apply(ctx)
    const ticks = () => {
      let result
      routes.get('/kaka/life/tick')({ headers: {} }, { writeHead() {}, end(body) { result = JSON.parse(body) } })
      return result.ticks
    }
    const before = ticks()
    const stop = activate()
    assert.equal(ticks(), before + 1)
    assert.equal(handles.size, 1)
    await Promise.resolve()
    const [old] = handles
    old()
    assert.equal(ticks(), before + 2)
    stop()
    assert.equal(handles.size, 0)
    const stopAgain = activate()
    await Promise.resolve()
    old()
    assert.equal(ticks(), before + 3)
    assert.equal(handles.size, 1)
    stopAgain()
    assert.equal(handles.size, 0)
  })
}
