import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import ts from 'typescript'

// Guard against dropping the UI entry from the program or weakening the Host
// require() contract to any: both used to let broken UI code pass typecheck.
test('typecheck includes the UI and rejects invalid primitive props and React state', () => {
  const configPath = path.resolve('jsconfig.json')
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  assert.equal(config.error, undefined)
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath))
  assert.deepEqual(parsed.errors, [])
  const entry = path.resolve('src/client/index.js')
  assert.ok(parsed.fileNames.some(file => path.resolve(file) === entry))
  const host = ts.createCompilerHost(parsed.options)
  const readFile = host.readFile.bind(host)
  host.readFile = file => {
    const text = readFile(file)
    if (path.resolve(file) !== entry) return text
    return text.replace('    const P = primitives', `    const P = primitives
    h(P.Button, { size: 123 })
    const [, setTypedState] = React.useState('initial')
    setTypedState(123)`)
  }
  const program = ts.createProgram(parsed.fileNames, parsed.options, host)
  const errors = ts.getPreEmitDiagnostics(program).filter(error => error.file && path.resolve(error.file.fileName) === entry)
  assert.ok(errors.some(error => error.code === 2769), 'invalid Button props must be rejected')
  assert.ok(errors.some(error => error.code === 2345), 'invalid React state must be rejected')
})
