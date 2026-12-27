// Main process only. Rely on Windows protection for the current account.
// There is no plaintext, shared-password or application-key fallback.
class ProtectionError extends Error {}

class DraftProtection {
  constructor(storage, platform = process.platform) {
    this.storage = storage
    this.platform = platform
  }

  async available() {
    if (this.platform !== 'win32') return false
    try { return await this.storage.isAsyncEncryptionAvailable() === true }
    catch { return false }
  }

  async seal(purpose, value) {
    try {
      if (!await this.available()) throw new ProtectionError()
      const plain = JSON.stringify({ version: 1, purpose, value })
      const encrypted = await this.storage.encryptStringAsync(plain)
      if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw new ProtectionError()
      return encrypted.toString('base64')
    } catch {
      // Do not expose errors containing provider details or draft text.
      throw new ProtectionError()
    }
  }

  async open(purpose, encoded) {
    try {
      if (typeof encoded !== 'string' || !encoded || !await this.available()) throw new ProtectionError()
      const encrypted = Buffer.from(encoded, 'base64')
      if (encrypted.toString('base64') !== encoded) throw new ProtectionError()
      const { result } = await this.storage.decryptStringAsync(encrypted)
      const decoded = JSON.parse(result)
      if (decoded?.version !== 1 || decoded.purpose !== purpose) throw new ProtectionError()
      return decoded.value
    } catch {
      throw new ProtectionError()
    }
  }
}

module.exports = { DraftProtection, ProtectionError }
