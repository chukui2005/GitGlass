// A controllable stand-in for the OS provider. Only test-local opaque handles
// go on disk. Real Windows protection is exercised by the Electron window tests.
function draftStorage() {
  const values = new Map()
  return {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async text => {
      const id = 'handle-' + values.size
      values.set(id, text)
      return Buffer.from(id)
    }),
    decryptStringAsync: vi.fn(async handle => {
      const text = values.get(handle.toString())
      if (text == null) throw new Error('Wrong user')
      return { result: text, shouldReEncrypt: false }
    }),
  }
}

module.exports = { draftStorage }
